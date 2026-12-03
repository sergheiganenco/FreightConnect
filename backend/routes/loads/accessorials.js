// Extra charges (detention, lumper and so on): request, approve, reject.
const { body, param } = require('express-validator');
const auth = require('../../middlewares/authMiddleware');
const validate = require('../../middlewares/validate');
const { auditLog } = require('../../middlewares/auditLogger');
const { unverifiedFee } = require('../../services/opsDesk');
const Load = require('../../models/Load');
const { notifyUserSafe, notifyAdmins } = require('../../utils/notifyUser');
const { isAutoPayable, chargeEventBillable } = require('../../services/detentionBillingService');
const accessorialPayment = require('../../services/accessorialPayment');
const getStripe = require('../../services/stripeClient');

module.exports = (router, shared) => {
  const { io } = shared;

  // ========================================================================
  //  ACCESSORIAL CHARGES — The settlement loop
  //  Carrier requests → shipper approves (settles payout) or rejects.
  // ========================================================================

  // POST /:id/accessorials — carrier requests an accessorial charge
  router.post('/:id/accessorials', auth, async (req, res) => {
    try {
      const load = await Load.findById(req.params.id);
      if (!load) return res.status(404).json({ error: 'Load not found' });

      const isCarrier = String(load.acceptedBy) === (req.user.companyOwnerId || req.user.userId);
      const isAdmin = req.user.role === 'admin';
      if (!isCarrier && !isAdmin) {
        return res.status(403).json({ error: 'Only the assigned carrier or an admin can request accessorials' });
      }

      const { type, description, amountCents } = req.body;

      // Detention charges are system-generated from verified dwell events and are
      // NEVER carrier-creatable — their amount is server-authoritative
      // (see services/detentionBillingService.js). Block manual creation.
      if (type === 'detention') {
        return res.status(403).json({ error: 'Detention charges are generated automatically from verified dwell events and cannot be created manually.' });
      }

      const allowedTypes = ['lumper', 'tonu', 'layover', 'other'];
      if (!allowedTypes.includes(type)) {
        return res.status(400).json({ error: `type must be one of: ${allowedTypes.join(', ')}` });
      }
      if (!Number.isInteger(amountCents) || amountCents <= 0) {
        return res.status(400).json({ error: 'amountCents must be a positive integer (cents)' });
      }

      // A lumper fee is repaid against its receipt: the photo must already be on the load (Photos, kind "receipt").
      let receiptEvidenceId = null;
      if (type === 'lumper' && isCarrier) {
        const withPhotos = await Load.findById(load._id).select('+evidence').lean();
        const used = new Set(load.accessorialCharges.map((c) => String(c.receiptEvidenceId || '')));
        const receipt = (withPhotos.evidence || []).filter((e) => e.kind === 'receipt' && !e.archived
          && String(e.companyId) === String(load.acceptedBy) && !used.has(String(e._id))).pop();
        if (!receipt) {
          return res.status(400).json({ error: 'Add a photo of the lumper receipt first (Photos, kind "receipt"). Each receipt backs one lumper charge.', reason: 'receipt_required' });
        }
        receiptEvidenceId = receipt._id;
      }

      // One conditional write: two requests at once cannot both claim the same receipt.
      const chargeId = new (require('mongoose').Types.ObjectId)();
      const saved = await Load.findOneAndUpdate(
        { _id: load._id, acceptedBy: load.acceptedBy, ...(receiptEvidenceId ? { 'accessorialCharges.receiptEvidenceId': { $ne: receiptEvidenceId } } : {}) },
        { $push: { accessorialCharges: {
          _id: chargeId,
          type,
          description: description || null,
          amountCents,
          status: 'pending',
          requestedBy: req.user.userId,
          requestedAt: new Date(),
          evidenceUrls: [], // client-supplied links are not stored; proof is a photo on the load
          receiptEvidenceId,
        } } },
        { new: true }
      );
      if (!saved) return res.status(409).json({ error: 'That receipt already backs a charge, or the load changed. Try again.' });
      const charge = saved.accessorialCharges.id(chargeId);

      try {
        await notifyUserSafe(load.postedBy, {
          type: 'accessorial_requested',
          title: 'Accessorial Charge Requested',
          body: `Carrier requested a ${type} charge of $${(amountCents / 100).toFixed(2)} on "${load.title}".`,
          link: '/dashboard/shipper/loads',
          metadata: { loadId: load._id, chargeId: charge._id, type, amountCents },
        });
      } catch (_) {}
      try {
        io.to(`user_${load.postedBy}`).emit('load:accessorialRequested', {
          loadId: load._id,
          chargeId: charge._id,
          type,
          amountCents,
        });
      } catch (_) {}

      res.status(201).json({ charge });
    } catch (err) {
      console.error('Error requesting accessorial:', err);
      res.status(500).json({ error: 'Server error' });
    }
  });

  // PUT /:id/accessorials/:chargeId/approve — shipper approves + settles payout
  router.put('/:id/accessorials/:chargeId/approve', auth, async (req, res) => {
    try {
      const load = await Load.findById(req.params.id);
      if (!load) return res.status(404).json({ error: 'Load not found' });

      const isShipper = String(load.postedBy) === (req.user.companyOwnerId || req.user.userId);
      const isAdmin = req.user.role === 'admin';
      if (!isShipper && !isAdmin) {
        return res.status(403).json({ error: 'Only the shipper or an admin can approve accessorials' });
      }

      const charge = load.accessorialCharges.id(req.params.chargeId);
      if (!charge) return res.status(404).json({ error: 'Charge not found' });
      if (charge.status !== 'pending') {
        return res.status(409).json({ error: `Charge is not pending (status: ${charge.status})` });
      }

      // Detention is frozen: the shipper may only approve the exact amount +
      // evidence they were shown. If a recalculation re-proposed a new amount,
      // the stored evidenceHash changed and the stale approval is rejected.
      if (charge.source === 'system_detention') {
        const { evidenceHashShown } = req.body;
        if (!evidenceHashShown || evidenceHashShown !== charge.evidenceHash) {
          return res.status(409).json({
            error: 'This detention charge was updated since you last viewed it. Please re-review the current amount and evidence before approving.',
          });
        }
      }

      // A charge whose dwell event was cancelled, or belongs to an earlier booking, can never be approved.
      if (!(await chargeEventBillable(load, charge))) {
        return res.status(409).json({ error: 'This detention charge belongs to a cancelled or earlier booking and cannot be approved.' });
      }
      // Unverified / legacy (null) location: the approval is recorded but nothing is collected or paid until an
      // admin confirms (PUT .../confirm-unverified). settleAccessorialCharge and the collector enforce this too.
      const heldForReview = !isAutoPayable(charge);

      // Collect the approved charge from the shipper's saved card before anything is paid out.
      // Off until ENABLE_ACCESSORIAL_COLLECTION is set, so turning Stripe on does not by itself start charging
      // cards for extra charges. With Stripe on and collection off, an approved charge waits unpaid.
      const collectionEnabled = process.env.ENABLE_ACCESSORIAL_COLLECTION === 'true';
      let collect = null;
      // A charge whose dwell position was not authenticated (link-token fix / manual check-in) is never auto-collected.
      if (collectionEnabled && !heldForReview) {
        try {
          collect = await accessorialPayment.collectAccessorialFromShipper(load._id, charge._id);
        } catch (e) {
          console.error('[accessorial collect] error:', e.message);
          collect = { ok: false, code: 'error', error: e.message };
        }
        // A card failure (declined, etc.) keeps the charge pending and is shown to the shipper.
        // No card or no mandate: the approval is recorded and the charge waits unpaid.
        if (collect && collect.ok === false && !collect.requiresAction &&
            !['stripe_unavailable', 'no_payment_method', 'no_mandate'].includes(collect.code)) {
          return res.status(402).json({ error: collect.error || 'Shipper payment failed', code: collect.code });
        }
      }

      charge.status = 'approved';
      charge.approvedBy = req.user.userId;
      charge.approvedAt = new Date();
      // Tamper-evident approval record — this, not the click, is the chargeback defense.
      if (charge.source === 'system_detention') {
        charge.approvalAudit = {
          approverUserId: req.user.userId,
          approvedAt: charge.approvedAt,
          amountCentsApproved: charge.amountCents,
          evidenceHashShown: charge.evidenceHash,
        };
      }
      accessorialPayment.recordCollection(charge, collect);
      await load.save();

      if (heldForReview) {
        if (load.acceptedBy) {
          try {
            await notifyUserSafe(load.acceptedBy, {
              type: 'accessorial_review',
              title: 'Detention Awaiting Manual Review',
              body: `The shipper approved your detention charge of $${(charge.amountCents / 100).toFixed(2)} on "${load.title}", but it is awaiting manual review because the arrival or departure location was not verified. It will not be paid until our team confirms it.`,
              link: '/dashboard/carrier/my-loads',
              metadata: { loadId: load._id, chargeId: charge._id },
            });
          } catch (_) {}
        }
        try { await notifyAdmins({ type: 'detention_review', title: 'Unverified detention awaiting confirmation', body: `Load ${load._id}: shipper approved a detention charge whose location was not verified (charge ${charge._id}).`, link: '/dashboard/admin', metadata: { loadId: String(load._id), chargeId: String(charge._id) } }); } catch (_) {}
        return res.json({ charge, awaitingReview: true, message: 'Approved. This charge is awaiting manual review because the location was not verified; it will not be collected or paid until our team confirms it.' });
      }

      // SCA required — do NOT settle yet; the webhook settles once the shipper
      // completes authentication and the collection PI succeeds.
      if (collect && collect.requiresAction) {
        return res.json({ charge, requiresAction: true, clientSecret: collect.clientSecret });
      }

      // Pay the carrier. With payments on this does nothing until the shipper's money is in.
      try {
        const r = await accessorialPayment.settleAccessorialCharge(load._id, req.params.chargeId);
        if (r && r.error) console.warn('[accessorial settle]', r.error);
      } catch (e) { console.warn('[accessorial settle] failed:', e.message); }

      if (load.acceptedBy) {
        try {
          await notifyUserSafe(load.acceptedBy, {
            type: 'accessorial_approved',
            title: 'Accessorial Charge Approved',
            body: `Your ${charge.type} charge of $${(charge.amountCents / 100).toFixed(2)} on "${load.title}" was approved.`,
            link: '/dashboard/carrier/my-loads',
            metadata: { loadId: load._id, chargeId: charge._id },
          });
        } catch (_) {}
        try {
          io.to(`user_${load.acceptedBy}`).emit('load:accessorialApproved', {
            loadId: load._id,
            chargeId: charge._id,
          });
        } catch (_) {}
      }

      res.json({ charge });
    } catch (err) {
      console.error('Error approving accessorial:', err);
      res.status(500).json({ error: 'Server error' });
    }
  });

  // PUT /:id/accessorials/:chargeId/confirm-unverified — ADMIN confirms a shipper-approved detention charge whose
  // dwell location was not verified (or is legacy/null), then collection (if enabled) and payout proceed.
  router.put('/:id/accessorials/:chargeId/confirm-unverified', auth, async (req, res) => {
    try {
      if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
      const load = await Load.findById(req.params.id);
      if (!load) return res.status(404).json({ error: 'Load not found' });
      const charge = load.accessorialCharges.id(req.params.chargeId);
      if (!charge) return res.status(404).json({ error: 'Charge not found' });
      if (charge.source !== 'system_detention' || charge.status !== 'approved' || isAutoPayable(charge)) {
        return res.status(409).json({ error: 'Only a shipper-approved detention charge awaiting location review can be confirmed' });
      }
      if (!(await chargeEventBillable(load, charge))) {
        return res.status(409).json({ error: 'This detention charge belongs to a cancelled or earlier booking' });
      }
      charge.adminConfirmedAt = new Date();
      charge.adminConfirmedBy = req.user.userId;
      await load.save();

      let collect = null;
      if (process.env.ENABLE_ACCESSORIAL_COLLECTION === 'true') {
        try { collect = await accessorialPayment.collectAccessorialFromShipper(load._id, charge._id); }
        catch (e) { collect = { ok: false, code: 'error', error: e.message }; }
        if (collect && collect.ok === false && !collect.requiresAction &&
            !['stripe_unavailable', 'no_payment_method', 'no_mandate'].includes(collect.code)) {
          return res.status(402).json({ error: collect.error || 'Shipper payment failed', code: collect.code });
        }
        accessorialPayment.recordCollection(charge, collect);
        await load.save();
        if (collect && collect.requiresAction) {
          return res.json({ charge, requiresAction: true, clientSecret: collect.clientSecret });
        }
      }
      let settled = null;
      try {
        settled = await accessorialPayment.settleAccessorialCharge(load._id, charge._id);
      } catch (e) { console.warn('[accessorial confirm] settle failed:', e.message); }
      if (load.acceptedBy) {
        try { await notifyUserSafe(load.acceptedBy, { type: 'accessorial_approved', title: 'Detention Confirmed', body: `Our team confirmed your detention charge of $${(charge.amountCents / 100).toFixed(2)} on "${load.title}".`, link: '/dashboard/carrier/my-loads', metadata: { loadId: load._id, chargeId: charge._id } }); } catch (_) {}
      }
      res.json({ charge, settled });
    } catch (err) {
      console.error('Error confirming unverified accessorial:', err);
      res.status(500).json({ error: 'Server error' });
    }
  });

  // PUT /:id/accessorials/:chargeId/collected-offline - ADMIN records that the shipper paid an approved fee outside
  // the platform (cheque / wire). Moves no money and never pays the carrier through the platform.
  const adminOnly = (req, res, next) => (req.user.role === 'admin' ? next() : res.status(403).json({ error: 'Admin only' }));
  router.put('/:id/accessorials/:chargeId/collected-offline', auth, adminOnly,
    [param('id').isMongoId(), param('chargeId').isMongoId(), body('reference').isString().trim().isLength({ min: 3, max: 200 }).withMessage('Enter the cheque or transfer reference (3 to 200 characters).')],
    validate, auditLog('accessorial', 'UPDATE'), async (req, res) => {
    try {
      const load = await Load.findById(req.params.id);
      if (!load) return res.status(404).json({ error: 'Load not found' });
      const charge = load.accessorialCharges.id(req.params.chargeId);
      if (!charge) return res.status(404).json({ error: 'Charge not found' });
      if (charge.shipperPaymentStatus === 'requires_action') {
        return res.status(409).json({ error: "The shipper's card payment for this charge is in progress. Wait for it to finish or fail." });
      }
      if (charge.status !== 'approved' || ['collected', 'collected_offline'].includes(charge.shipperPaymentStatus) || charge.offlineRecordedAt || unverifiedFee(charge)) {
        return res.status(409).json({ error: 'Only an approved fee that has not been collected, and is not waiting for location review, can be recorded as collected outside the platform' });
      }
      // A failed card attempt may still be open at Stripe: close it first so it cannot succeed later.
      const stripe = getStripe();
      if (stripe && charge.shipperPaymentStatus === 'failed' && charge.shipperPaymentIntentId) {
        try { await stripe.paymentIntents.cancel(charge.shipperPaymentIntentId); }
        catch (e) {
          let state = null;
          try { state = (await stripe.paymentIntents.retrieve(charge.shipperPaymentIntentId)).status; } catch (_) {}
          if (state !== 'canceled') return res.status(409).json({ error: "The shipper's card payment for this charge could not be cancelled, so nothing was recorded. Check it in Stripe." });
        }
      }
      // One conditional write: only if nothing changed the charge since it was read.
      const r = await Load.updateOne(
        { _id: load._id, accessorialCharges: { $elemMatch: { _id: charge._id, status: 'approved', shipperPaymentStatus: { $in: ['none', 'failed', null] }, offlineRecordedAt: null } } },
        { $set: { 'accessorialCharges.$.shipperPaymentStatus': 'collected_offline', 'accessorialCharges.$.offlineReference': req.body.reference, 'accessorialCharges.$.offlineRecordedBy': req.user.userId, 'accessorialCharges.$.offlineRecordedAt': new Date() } },
      );
      if (!r.modifiedCount) return res.status(409).json({ error: 'This charge changed while you were recording it. Reload and try again.' });
      const saved = (await Load.findById(load._id).select('accessorialCharges')).accessorialCharges.id(charge._id);

      const amount = `$${(charge.amountCents / 100).toFixed(2)}`;
      try { await notifyUserSafe(load.postedBy, { type: 'accessorial_collected_offline', title: 'Extra Charge Recorded as Paid', body: `Our team recorded your ${charge.type} charge of ${amount} on "${load.title}" as paid outside the platform.`, link: '/dashboard/shipper/loads', metadata: { loadId: load._id, chargeId: charge._id } }); } catch (_) {}
      if (load.acceptedBy) {
        try { await notifyUserSafe(load.acceptedBy, { type: 'accessorial_collected_offline', title: 'Extra Charge Paid Outside the Platform', body: `The shipper paid your ${charge.type} charge of ${amount} on "${load.title}" outside the platform. It will not be paid out through FreightConnect.`, link: '/dashboard/carrier/my-loads', metadata: { loadId: load._id, chargeId: charge._id } }); } catch (_) {}
      }
      res.json({ charge: saved });
    } catch (err) {
      console.error('Error recording offline accessorial collection:', err);
      res.status(500).json({ error: 'Server error' });
    }
  });

  // PUT /:id/accessorials/:chargeId/reject — shipper rejects
  router.put('/:id/accessorials/:chargeId/reject', auth, async (req, res) => {
    try {
      const load = await Load.findById(req.params.id);
      if (!load) return res.status(404).json({ error: 'Load not found' });

      const isShipper = String(load.postedBy) === (req.user.companyOwnerId || req.user.userId);
      const isAdmin = req.user.role === 'admin';
      if (!isShipper && !isAdmin) {
        return res.status(403).json({ error: 'Only the shipper or an admin can reject accessorials' });
      }

      const charge = load.accessorialCharges.id(req.params.chargeId);
      if (!charge) return res.status(404).json({ error: 'Charge not found' });
      if (charge.status !== 'pending') {
        return res.status(409).json({ error: `Charge is not pending (status: ${charge.status})` });
      }

      const { reason } = req.body;
      charge.status = 'rejected';
      charge.rejectionReason = reason || null;
      charge.rejectedBy = req.user.userId;
      charge.rejectedAt = new Date();
      await load.save();

      if (load.acceptedBy) {
        try {
          await notifyUserSafe(load.acceptedBy, {
            type: 'accessorial_rejected',
            title: 'Accessorial Charge Rejected',
            body: `Your ${charge.type} charge of $${(charge.amountCents / 100).toFixed(2)} on "${load.title}" was rejected.${reason ? ` Reason: ${reason}` : ''}`,
            link: '/dashboard/carrier/my-loads',
            metadata: { loadId: load._id, chargeId: charge._id },
          });
        } catch (_) {}
      }

      res.json({ charge });
    } catch (err) {
      console.error('Error rejecting accessorial:', err);
      res.status(500).json({ error: 'Server error' });
    }
  });
};
