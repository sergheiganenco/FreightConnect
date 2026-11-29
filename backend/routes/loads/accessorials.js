// Extra charges (detention, lumper and so on): request, approve, reject.
const auth = require('../../middlewares/authMiddleware');
const Load = require('../../models/Load');
const { notifyUserSafe, notifyAdmins } = require('../../utils/notifyUser');
const { isAutoPayable, chargeEventBillable } = require('../../services/detentionBillingService');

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

      // Path B — for system detention, COLLECT from the shipper off-session
      // before settling to the carrier. Falls back to accrual (Path A) when
      // Stripe / saved card / mandate aren't available.
      //
      // GATED behind ENABLE_ACCESSORIAL_COLLECTION so that configuring Stripe
      // (e.g. to field-test escrow) does NOT auto-enable off-session shipper
      // collection. Keep it false until the flow has been field-tested; until
      // then approval settles via Path A (accrual) exactly as today.
      const collectionEnabled = process.env.ENABLE_ACCESSORIAL_COLLECTION === 'true';
      let collect = null;
      // A charge whose dwell position was not authenticated (link-token fix / manual check-in) is never auto-collected.
      if (collectionEnabled && charge.source === 'system_detention' && !heldForReview) {
        try {
          const escrow = require('../../services/escrowService');
          collect = await escrow.collectAccessorialFromShipper(load._id, charge._id);
        } catch (e) {
          console.error('[accessorial collect] error:', e.message);
          collect = { ok: false, code: 'error', error: e.message };
        }
        // A genuine card failure (declined, etc.) → keep the charge pending and
        // surface to the shipper. Missing Stripe/card/mandate falls back to Path A.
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
        if (collect && collect.requiresAction) {
          charge.shipperPaymentStatus = 'requires_action';
          charge.shipperPaymentIntentId = collect.paymentIntentId || null;
        } else if (collect && collect.ok) {
          charge.shipperPaymentStatus = 'collected';
          charge.shipperPaymentIntentId = collect.paymentIntentId || null;
        }
      }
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

      // Settle the payout to the carrier (Path B: funded by the collection above;
      // Path A fallback: from platform float when collection wasn't possible).
      try {
        const { settleAccessorialCharge } = require('../paymentRoutes');
        if (typeof settleAccessorialCharge === 'function') {
          const r = await settleAccessorialCharge(load._id, req.params.chargeId);
          if (r && r.error) console.warn('[accessorial settle]', r.error);
        }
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
        try { collect = await require('../../services/escrowService').collectAccessorialFromShipper(load._id, charge._id); }
        catch (e) { collect = { ok: false, code: 'error', error: e.message }; }
        if (collect && collect.ok === false && !collect.requiresAction &&
            !['stripe_unavailable', 'no_payment_method', 'no_mandate'].includes(collect.code)) {
          return res.status(402).json({ error: collect.error || 'Shipper payment failed', code: collect.code });
        }
        if (collect && collect.requiresAction) {
          charge.shipperPaymentStatus = 'requires_action';
          charge.shipperPaymentIntentId = collect.paymentIntentId || null;
          await load.save();
          return res.json({ charge, requiresAction: true, clientSecret: collect.clientSecret });
        }
        if (collect && collect.ok) {
          charge.shipperPaymentStatus = 'collected';
          charge.shipperPaymentIntentId = collect.paymentIntentId || null;
          await load.save();
        }
      }
      let settled = null;
      try {
        const { settleAccessorialCharge } = require('../paymentRoutes');
        settled = await settleAccessorialCharge(load._id, charge._id);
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
