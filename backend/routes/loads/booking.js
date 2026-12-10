// Booking: auto-tender answers, schedule check, accepting a load, assigning a driver.
const { body, param } = require('express-validator');
const auth = require('../../middlewares/authMiddleware');
const validate = require('../../middlewares/validate');
const Load = require('../../models/Load');
const User = require('../../models/User');
const StatusHistory = require('../../models/StatusHistory');
const { checkScheduleConflicts } = require('../../services/scheduleConflictService');
const { notifyUserSafe } = require('../../utils/notifyUser');
const antiFraudGuard = require('../../services/antiFraudGuard');
const { checkLoadEligibility } = require('../../services/loadEligibility');
const { carrierCanSeeLoad, tenderBookable } = require('../../services/loadVisibility');
const tenderService = require('../../services/tenderService');
const { versionIs } = require('../../services/bookingGuard');
const { managerOnly: bookingRole } = require('../../middlewares/companyRoles');
const freightPayment = require('../../services/freightPayment');

module.exports = (router, shared) => {
  const { io, TERMS_CHANGED, companyOf, autoGenerateRateCon } = shared;

  // ----------------------------------------
  // Auto-tender. GET: the posting shipper company sees the line and each carrier's answer.
  // POST decline: the carrier company holding the offer passes; the next carrier in line is offered at once.
  // ----------------------------------------
  router.get('/:id/tender', auth, param('id').isMongoId(), validate, async (req, res) => {
    try {
      if (req.user.role !== 'shipper') return res.status(403).json({ error: 'Forbidden' });
      const r = await tenderService.statusForShipper({ loadId: req.params.id, shipperCompanyId: companyOf(req) });
      if (r.error) return res.status(r.status).json({ error: r.error });
      res.json(r);
    } catch (err) {
      console.error('[GET /loads/:id/tender] failed:', err.message);
      res.status(500).json({ error: 'Server error' });
    }
  });
  router.post('/:id/tender/decline', auth, param('id').isMongoId(),
    body('reason').optional({ nullable: true }).isString().isLength({ max: 200 }).withMessage('reason must be text of 200 characters or fewer'),
    validate, async (req, res) => {
    try {
      if (req.user.role !== 'carrier') return res.status(403).json({ error: 'Forbidden' });
      if (req.user.companyRole === 'driver') return res.status(403).json({ error: 'Only the company owner or a dispatcher can answer an offer.' });
      const reason = typeof req.body.reason === 'string' ? req.body.reason.replace(/[\u0000-\u001f<>]/g, ' ').trim() : undefined;
      const r = await tenderService.decline({ loadId: req.params.id, carrierCompanyId: companyOf(req), reason: reason || undefined });
      if (r.error) return res.status(r.status).json({ error: r.error });
      res.json({ success: true });
    } catch (err) {
      console.error('[POST /loads/:id/tender/decline] failed:', err.message);
      res.status(500).json({ error: 'Server error' });
    }
  });

  // ----------------------------------------
  // GET /api/loads/:id/schedule-check — Pre-accept schedule conflict check
  // Carrier calls this BEFORE accepting to see warnings/blockers
  // ----------------------------------------
  router.get("/:id/schedule-check", auth, async (req, res) => {
    try {
      if (req.user.role !== 'carrier') return res.status(403).json({ error: 'Carriers only' });
      const load = await Load.findById(req.params.id);
      if (!load) return res.status(404).json({ error: 'Load not found' });

      const result = await checkScheduleConflicts(req.user.companyOwnerId || req.user.userId, load);
      res.json(result);
    } catch (err) {
      console.error('Error checking schedule:', err);
      res.status(500).json({ error: 'Server error' });
    }
  });

  // ----------------------------------------
  // PUT /api/loads/:id/accept - Accept a Load (atomic — prevents double-accept)
  // ----------------------------------------
  router.put("/:id/accept", auth, bookingRole, async (req, res) => {
    try {
      // A sub-account books on behalf of its company: ownership, the eligibility/
      // fraud gate, and verification/fleet/insurance all resolve to the owner account.
      const companyId = req.user.companyOwnerId || req.user.userId;
      // Pre-fetch the carrier COMPANY (verification/fleet live on the owner) and the
      // load for the anti-fraud evaluation.
      const carrier = await User.findById(companyId)
        .select('role verification fleet carrierEndorsements');
      const loadToCheck = await Load.findById(req.params.id);
      if (!loadToCheck) {
        return res.status(404).json({ error: "Load not found" });
      }
      // First-look: a non-preferred carrier cannot book a preferred load early.
      if (!(await carrierCanSeeLoad(loadToCheck, companyId))) {
        return res.status(404).json({ error: "Load not found" });
      }

      // Anti bait-and-switch: a carrier that sends the termsVersion it was looking at is only booked on those terms.
      // (Loads from before the field existed are version 1.) The same condition is in the atomic update below.
      let seenVersion = null;
      if (req.body?.termsVersion != null) {
        seenVersion = Number(req.body.termsVersion);
        if (!Number.isInteger(seenVersion) || seenVersion < 1) return res.status(400).json({ error: 'termsVersion must be a positive integer' });
        if (loadToCheck.status === 'open' && seenVersion !== (loadToCheck.termsVersion || 1)) return res.status(409).json(TERMS_CHANGED);
      }

      // Optional: the company truck this booking is planned for (Autopilot). It only links the load to the truck so the
      // next plan starts after it; the truck's own status is not touched.
      let planTruckId = null;
      if (req.body?.truckId != null) {
        planTruckId = typeof req.body.truckId === 'string' ? req.body.truckId : '';
        if (!(carrier?.fleet || []).some((t) => t.truckId === planTruckId)) return res.status(400).json({ error: 'Truck not found in your fleet' });
      }

      // Coordinates are required for routing/rate-con/tracking. Check BEFORE booking
      // so a geocode-less load can't be half-booked (accepted in the DB but returning
      // an error with no rate confirmation, chat thread, or status history).
      if (!loadToCheck.originLat || !loadToCheck.originLng || !loadToCheck.destinationLat || !loadToCheck.destinationLng) {
        return res.status(400).json({ error: "Load is missing required location coordinates" });
      }

      // ── Eligibility guard: equipment subtype + endorsement requirements ─────
      // Carrier-level endorsements are checked here; the assigned driver is
      // re-checked at PUT /:id/assign-driver (driver may not be set yet).
      {
        const eligibility = checkLoadEligibility({ load: loadToCheck, carrier });
        if (!eligibility.eligible) {
          return res.status(403).json({
            error: 'Not eligible for this load',
            reasons: eligibility.reasons,
          });
        }
      }

      // ── Anti-fraud guard: identity, insurance, double-broker / bot signals ──
      // Hard-blocks unverified identity and lapsed/expired insurance (no stolen
      // MC numbers). Replaces the old inline verification + insurance checks.
      const fraudResult = await antiFraudGuard.evaluateAcceptance({
        load: loadToCheck,
        carrier,
        req,
      });
      if (!fraudResult.allowed) {
        return res.status(403).json({
          error: 'Cannot accept load: ' + fraudResult.reasons.join('; '),
          reasons: fraudResult.reasons,
          verificationStatus: carrier?.verification?.status || 'unverified',
        });
      }

      // Schedule conflict check — block if "blocking" conflicts exist
      // (carrier can bypass warnings with ?force=true). Checked against the
      // company's other loads.
      {
        const scheduleResult = await checkScheduleConflicts(companyId, loadToCheck);
        if (!scheduleResult.canAccept && req.query.force !== 'true') {
          return res.status(409).json({
            error: 'Schedule conflict prevents accepting this load',
            scheduleConflicts: scheduleResult.conflicts,
            summary: scheduleResult.summary,
          });
        }
      }

      // Atomic: only succeeds if load is still open and not yet accepted.
      // Also records the device/identity fingerprint + any soft risk flags for audit.
      const acceptanceFingerprint = antiFraudGuard.buildFingerprint(req, companyId);
      const acceptUpdate = {
        status: "accepted",
        acceptedBy: companyId,
        acceptanceFingerprint,
      };
      if (fraudResult.riskFlags && fraudResult.riskFlags.length > 0) {
        acceptUpdate.riskFlags = fraudResult.riskFlags;
      }
      acceptUpdate.assignedTruckId = planTruckId; // null when none: a link from an earlier booking never survives
      const acceptFilter = { _id: req.params.id, status: "open", acceptedBy: null, ...tenderBookable(companyId) };
      // Always conditional on the terms this request was checked against: the version the carrier saw, else the one just read.
      const gatedVersion = seenVersion ?? (loadToCheck.termsVersion || 1);
      acceptFilter.termsVersion = versionIs(gatedVersion);
      const load = await Load.findOneAndUpdate(acceptFilter, { $set: acceptUpdate }, { new: true });

      if (!load) {
        const exists = await Load.findById(req.params.id);
        if (!exists) return res.status(404).json({ error: "Load not found" });
        if (exists.status === 'open' && !exists.acceptedBy && gatedVersion !== (exists.termsVersion || 1)) {
          return res.status(409).json(TERMS_CHANGED);
        }
        return res.status(409).json({ error: "Load is no longer available — already accepted by another carrier" });
      }

      if (fraudResult.riskFlags && fraudResult.riskFlags.length > 0) {
        console.warn(`[antiFraudGuard] Load ${load._id} accepted by carrier ${req.user.userId} with risk flags: ${fraudResult.riskFlags.join(', ')}`);
      }

      // Carriers can trust a load whose shipper has a card on file. Never blocks the booking.
      try {
        await Load.findByIdAndUpdate(load._id, { paymentAssured: await freightPayment.shipperHasPaymentMethod(load.postedBy) });
      } catch (_) { /* a trust signal only */ }
      await require('../../services/standbyService').buildStandby(load, companyId);

      // Card hold for the freight (the shipper confirms it in the browser). Never blocks the booking;
      // createHold reports problems instead of throwing.
      const hold = await freightPayment.createHold(load._id);
      if (hold.error && hold.error !== 'Stripe not configured') console.warn('[accept] card hold:', hold.error);

      // Auto-generate Rate Confirmation (non-blocking) — carrier = the company.
      autoGenerateRateCon(load._id, companyId, load.postedBy);

      // Auto-create a load_thread channel between the carrier company and shipper.
      try {
        await require('../../services/loadThread').openLoadThread({
          loadId: load._id, carrierId: companyId, shipperId: load.postedBy,
          welcome: '✓ Carrier accepted this load. You can now communicate directly here.', preview: 'Carrier accepted this load',
        });
      } catch (chatErr) {
        console.error("Failed to create load thread (non-fatal):", chatErr);
      }

      res.json({ message: "Load accepted successfully", load });

      // Record status history (non-blocking)
      StatusHistory.record('load', load._id, 'open', 'accepted', req.user.userId, 'Load accepted by carrier').catch(() => {});
    } catch (err) {
      console.error("Error accepting load:", err);
      res.status(500).json({ error: "Internal Server Error" });
    }
  });

  // ========================================================================
  //  DRIVER ASSIGNMENT — Carrier assigns a fleet driver to an accepted load
  //  Re-checks endorsement eligibility at the driver level (hazmat, etc.)
  // ========================================================================
  router.put('/:id/assign-driver', auth, bookingRole, async (req, res) => {
    try {
      const { driverId } = req.body;
      if (!driverId) return res.status(400).json({ error: 'driverId is required' });

      const load = await Load.findById(req.params.id);
      if (!load) return res.status(404).json({ error: 'Load not found' });

      // Must be the carrier company that accepted this load
      const companyId = req.user.companyOwnerId || req.user.userId;
      if (String(load.acceptedBy) !== companyId) {
        return res.status(403).json({ error: 'Only the carrier who accepted this load can assign a driver' });
      }

      // The driver roster lives on the company owner account.
      const carrier = await User.findById(companyId).select('drivers carrierEndorsements');
      if (!carrier) return res.status(404).json({ error: 'Carrier not found' });

      const driver = (carrier.drivers || []).find(d => d.driverId === driverId);
      if (!driver) return res.status(404).json({ error: 'Driver not found in your roster' });
      if (driver.status !== 'active') {
        return res.status(409).json({ error: `Driver is not active (status: ${driver.status})` });
      }

      // Re-run eligibility with the specific driver's endorsements
      const eligibility = checkLoadEligibility({ load, carrier, driver });
      if (!eligibility.eligible) {
        return res.status(403).json({
          error: 'Driver is not eligible for this load',
          reasons: eligibility.reasons,
        });
      }

      // Hours of service: a driver who cannot legally drive before pickup is not assigned.
      let hosWarning = null;
      {
        const { loginForDriver } = require('../../services/driverLink');
        const hosService = require('../../services/hosService');
        const loginId = (await loginForDriver(companyId, driver)) || (carrier.drivers.length === 1 ? companyId : null);
        const hos = loginId ? await hosService.driverHos(loginId, await hosService.settingsFor(companyId)) : null;
        const check = hosService.hoursCheck(hos, load.pickupTimeWindow?.end || load.pickupTimeWindow?.start);
        if (!check.ok) return res.status(409).json({ error: check.message, code: 'driver_out_of_hours', readyAt: check.readyAt });
        hosWarning = check.warning || null;
      }

      const previousDriverId = load.assignedDriverId;
      load.assignedDriverId = driver.driverId;
      load.assignedDriverName = driver.name;
      await load.save();

      // The previous driver's login must stop receiving this load's chat live.
      if (previousDriverId && previousDriverId !== driver.driverId) {
        try {
          const prevLogin = await require('../../services/driverLink').loginForDriver(companyId, (carrier.drivers || []).find(d => d.driverId === previousDriverId));
          if (prevLogin) io.in(`user_${prevLogin}`).socketsLeave(require('../../services/loadThread').threadId(load._id));
        } catch (_) { /* no socket server */ }
      }

      // Tell the driver. Before this, the person who had to run the load was never told.
      if (previousDriverId !== driver.driverId) {
        try { await require('../../services/loadThread').postThreadNotice(load._id, `Driver changed to "${require('../../utils/reservedNames').cleanNameForNotice(driver.name)}".`); }
        catch (e) { console.error('[assign-driver] chat notice failed (non-fatal):', e.message); }
        // Conversation lists show the driver's name: have both companies refetch (the existing refresh event).
        try { for (const u of [load.postedBy, load.acceptedBy]) if (u) io.to(`user_${u}`).emit('chat:channelCreated', {}); } catch (_) { /* no socket server */ }
        try {
          const loginId = await require('../../services/driverLink').loginForDriver(companyId, driver);
          if (loginId) {
            notifyUserSafe(String(loginId), {
              type: 'load:assigned_to_you',
              title: 'A load was assigned to you',
              body: `"${load.title}": ${load.origin} to ${load.destination}. Pickup ${load.pickupTimeWindow?.start ? new Date(load.pickupTimeWindow.start).toUTCString() : 'time to be confirmed'}.`,
              link: '/dashboard/carrier/my-loads',
              metadata: { loadId: load._id, priority: 'high' },
            });
          }
        } catch (e) { console.error('[assign-driver] driver notice failed (non-fatal):', e.message); }
      }

      try {
        io.to(`user_${load.postedBy}`).emit('load:driverAssigned', {
          loadId: load._id,
          driverId: driver.driverId,
          driverName: driver.name,
        });
      } catch (_) {}

      res.json({ message: 'Driver assigned', load, hosWarning });
    } catch (err) {
      console.error('Error assigning driver:', err);
      res.status(500).json({ error: 'Server error' });
    }
  });
};
