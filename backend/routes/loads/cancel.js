// Cancelling a load, with the fee and re-posting rules.
const auth = require('../../middlewares/authMiddleware');
const Load = require('../../models/Load');
const { transitionLoadStatus } = require('../../services/loadStateMachine');
const { notifyUserSafe } = require('../../utils/notifyUser');
const { managerOnly: bookingRole } = require('../../middlewares/companyRoles');
const { body } = require('express-validator');
const validate = require('../../middlewares/validate');
const { isReservedName } = require('../../utils/reservedNames');

module.exports = (router, shared) => {
  const { releaseCardHold, reopenAfterCarrierDrop, cancelLoadCascade } = shared;

  // ========================================================================
  //  LOAD CANCELLATION — Real trucking business logic
  //
  //  Who can cancel and when:
  //    - Shipper can cancel an OPEN load freely (no fee)
  //    - Shipper can cancel an ACCEPTED load → carrier gets TONU fee ($250 default)
  //    - Carrier can cancel an ACCEPTED load → trust score penalty, shipper notified
  //    - Nobody can cancel an IN-TRANSIT load (must file dispute instead)
  //
  //  Financial handling:
  //    - If escrow exists → auto-refund to shipper (minus TONU if applicable)
  //    - TONU fee is transferred to carrier if shipper cancels after acceptance
  //    - Trust score adjusted: carrier cancel = -5 points, shipper late cancel = warning
  // ========================================================================

  router.put('/:id/cancel', auth, bookingRole, [body('reason').optional().isString().isLength({ max: 500 })], validate, async (req, res) => {
    try {
      const load = await Load.findById(req.params.id);
      if (!load) return res.status(404).json({ error: 'Load not found' });

      const { reason } = req.body;
      const userId = req.user.userId;           // the acting person (audit)
      const companyId = req.user.companyOwnerId || userId; // the company (ownership)
      const role   = req.user.role;

      // ── Validate who can cancel (company-level) ───────────────────
      const isShipper = String(load.postedBy) === companyId;
      const isCarrier = String(load.acceptedBy) === companyId;

      if (!isShipper && !isCarrier) {
        return res.status(403).json({ error: 'Only the shipper or assigned carrier can cancel' });
      }

      // Cannot cancel in-transit or delivered loads — must dispute
      if (load.status === 'in-transit') {
        return res.status(409).json({
          error: 'Cannot cancel an in-transit load. File a dispute instead.',
          suggestion: 'POST /api/exceptions with type: "dispute"',
        });
      }
      if (load.status === 'delivered') {
        return res.status(409).json({ error: 'Cannot cancel a delivered load' });
      }
      if (load.status === 'cancelled') {
        return res.status(409).json({ error: 'Load is already cancelled' });
      }

      // TONU: shipper cancels after a carrier accepted. Contract rate if any, else $250 (cents).
      const previousStatus = load.status;
      const owesTonu = isShipper && previousStatus === 'accepted' && !!load.acceptedBy;
      let tonuRate = 25000;
      if (owesTonu && load.contractId) {
        try {
          const Contract = require('../../models/Contract');
          const contract = await Contract.findById(load.contractId).select('pricing.accessorialRates.tonuCents');
          if (contract?.pricing?.accessorialRates?.tonuCents) tonuRate = contract.pricing.accessorialRates.tonuCents;
        } catch { /* use default */ }
      }

      // The one chat notice: who cancelled, why, the fee. Plain text, role words only, reason capped at 200.
      const cleanReason = String(reason ?? '').replace(/[^\p{L}\p{N} .,'()?!-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 200).trim();
      const notice = `Load cancelled by the ${isShipper ? 'shipper' : 'carrier'}.${cleanReason && !isReservedName(cleanReason) ? ` Reason: "${cleanReason}".` : ''}${owesTonu ? ` TONU fee: $${(tonuRate / 100).toFixed(2)}.` : ''}`;

      // Use state machine for atomic transition
      const result = await transitionLoadStatus(
        load._id,
        previousStatus,
        'cancelled',
        {
          cancelledBy: userId,
          cancelledByRole: role,
          cancelReason: reason || 'No reason provided',
          cancelledAt: new Date(),
        },
        userId,
        `Cancelled by ${role}: ${reason || 'no reason'}`,
        notice
      );

      if (!result.success) {
        return res.status(409).json({ error: result.error });
      }

      let tonuFeeCents = 0;
      let escrowRefunded = false;

      // Terminate dangling bids / appointments / trip references on the cancelled load.
      await cancelLoadCascade(load._id);

      // ── TONU logic: shipper cancels after carrier already accepted ──
      if (owesTonu) {
        // Carrier was committed — they get the TONU fee (rate worked out before the transition)
        tonuFeeCents = tonuRate;

        // Write the fee onto the load as a charge (and collect it when ENABLE_TONU_COLLECTION is on). Never blocks the cancel.
        try {
          await require('../../services/tonuService').recordAndCollectTonu({ loadId: load._id, amountCents: tonuRate, cancelledBy: userId });
        } catch (tonuErr) {
          console.error('[cancel] TONU charge not recorded:', tonuErr.message);
        }

        // Notify carrier about cancellation + TONU
        notifyUserSafe(load.acceptedBy, {
          type: 'load_cancelled',
          title: 'Load Cancelled — TONU Fee Owed',
          body: `Shipper cancelled "${load.title}" after you accepted. TONU fee: $${(tonuRate / 100).toFixed(2)} owed to you.`,
          link: '/dashboard/carrier/my-loads',
          metadata: { loadId: load._id, tonuFeeCents: tonuRate },
        });

        // Notify shipper about TONU charge
        notifyUserSafe(load.postedBy, {
          type: 'tonu_charged',
          title: 'TONU Fee Applied',
          body: `You cancelled "${load.title}" after carrier acceptance. TONU fee: $${(tonuRate / 100).toFixed(2)}.`,
          link: '/dashboard/shipper/loads',
          metadata: { loadId: load._id, tonuFeeCents: tonuRate },
        });
      }

      // ── Carrier cancels accepted load → trust penalty ──────────────
      if (isCarrier && previousStatus === 'accepted') {
        const { adjustScore } = require('../../services/trustScoreService');
        adjustScore(load.acceptedBy, 'carrier_cancelled_load', -5, load._id).catch(() => {}); // the carrier COMPANY, not the acting dispatcher/driver (userId stays in the audit trail)

        escrowRefunded = await reopenAfterCarrierDrop(load, userId, 'Reopened after carrier cancellation', reason);

        notifyUserSafe(load.postedBy, {
          type: 'carrier_cancelled',
          title: 'Carrier Dropped Your Load',
          body: `The carrier cancelled "${load.title}". Reason: ${reason || 'none given'}. Your load has been re-posted.`,
          link: '/dashboard/shipper/loads',
          metadata: { loadId: load._id },
        });

        // Same standby re-check + notify + marker clearing as a shipper release.
        const standbyNotified = await require('../../services/standbyService').notifyStandby(load);

        return res.json({
          message: 'Load cancelled. Your trust score has been adjusted (-5 points). Load re-posted for shipper.',
          loadStatus: 'open', // re-opened for shipper
          trustScorePenalty: -5,
          escrowRefunded,
          standbyNotified,
        });
      }

      // ── Shipper cancels open load (free, no penalty) ───────────────
      if (isShipper && previousStatus === 'open') {
        return res.json({
          message: 'Load cancelled successfully. No fees apply.',
          loadStatus: 'cancelled',
          tonuFeeCents: 0,
        });
      }

      // ── Default response (shipper cancelled accepted load) ─────────
      // Release the escrow hold (uncaptured authorization). TONU, when owed, is a
      // separate accessorial and is not netted here.
      try {
        escrowRefunded = await releaseCardHold(load._id, reason);
      } catch { /* non-critical */ }

      res.json({
        message: `Load cancelled by ${role}.`,
        loadStatus: 'cancelled',
        previousStatus,
        tonuFeeCents,
        escrowRefunded,
        reason: reason || 'No reason provided',
      });


    } catch (err) {
      console.error('Error cancelling load:', err);
      res.status(500).json({ error: 'Server error' });
    }
  });
};
