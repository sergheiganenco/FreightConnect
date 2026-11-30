// Disputes: either side files one, an admin resolves it.
const auth = require('../../middlewares/authMiddleware');
const Load = require('../../models/Load');
const { transitionLoadStatus } = require('../../services/loadStateMachine');
const { notifyUserSafe, notifyAdmins } = require('../../utils/notifyUser');

const DISPUTE_TYPES = Load.schema.path('disputeType').enumValues.filter(Boolean);
const MAX_CLAIM_CENTS = 100000000; // $1,000,000

module.exports = (router, shared) => {
  // ========================================================================
  //  DISPUTE FLOW — When things go wrong during/after transit
  //
  //  Real-world scenarios:
  //    - Cargo damaged during transit → carrier liable
  //    - Shipper claims short delivery → weigh/count dispute
  //    - Carrier claims incorrect freight description → overweight, hazmat undisclosed
  //    - Payment dispute → shipper refuses to pay
  //
  //  Flow:
  //    1. Either party files dispute → load status = 'disputed'; the shipper's card is not charged
  //    2. Both parties can add evidence (notes, photos via exceptions)
  //    3. Admin decides (Operations Desk); the card is charged for the carrier's share only:
  //       - "carrier_fault" → carrier paid nothing
  //       - "shipper_fault" → carrier paid in full
  //       - "split" → carrier paid the given share
  //       - "dismissed" → carrier paid in full (no fault found)
  // ========================================================================

  router.put('/:id/dispute', auth, async (req, res) => {
    try {
      const load = await Load.findById(req.params.id);
      if (!load) return res.status(404).json({ error: 'Load not found' });

      const userId = req.user.userId;
      const role   = req.user.role;
      const { evidenceUrls } = req.body;
      const text = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
      const reason = text(req.body.reason, 2000);
      const evidence = text(req.body.evidence, 2000);
      const type = DISPUTE_TYPES.includes(req.body.type) ? req.body.type : 'general';
      const claimAmountCents = req.body.claimAmountCents ?? 0;
      if (!Number.isInteger(claimAmountCents) || claimAmountCents < 0 || claimAmountCents > MAX_CLAIM_CENTS) {
        return res.status(400).json({ error: 'claimAmountCents must be a whole number of cents' });
      }

      // Only shipper or carrier on this load can dispute
      const isShipper = String(load.postedBy) === userId;
      const isCarrier = String(load.acceptedBy) === userId;
      if (!isShipper && !isCarrier && role !== 'admin') {
        return res.status(403).json({ error: 'Only parties on this load can file a dispute' });
      }

      // Can only dispute in-transit or delivered loads
      if (!['in-transit', 'delivered'].includes(load.status)) {
        return res.status(409).json({
          error: `Cannot dispute a load in "${load.status}" status. Use cancel for open/accepted loads.`,
        });
      }

      if (!reason) {
        return res.status(400).json({ error: 'Dispute reason is required' });
      }

      // Transition to disputed
      const result = await transitionLoadStatus(
        load._id,
        load.status,
        'disputed',
        {
          disputedBy: userId,
          disputedByRole: role,
          disputeReason: reason,
          disputeType: type,
          disputeClaimCents: claimAmountCents,
          disputeFiledAt: new Date(),
        },
        userId,
        `Dispute filed by ${role}: ${reason}`
      );

      if (!result.success) {
        return res.status(409).json({ error: result.error });
      }

      // Create an Exception record for admin tracking. Field names + enums must
      // match the Exception model exactly (loadId, filedByRole, title, note
      // shape {content,author}, and a valid `type`) — otherwise this silently
      // failed and disputes never showed up in the admin Exceptions queue.
      let exceptionId = null;
      try {
        const Exception = require('../../models/Exception');
        const EX_TYPE = { cargo_damage: 'cargo_damage', overcharge: 'overcharge' };
        const exRole = role === 'admin' ? 'system' : role; // enum: carrier|shipper|system
        const createdException = await Exception.create({
          loadId: load._id,
          filedBy: userId,
          filedByRole: exRole,
          type: Object.hasOwn(EX_TYPE, type) ? EX_TYPE[type] : 'dispute',
          severity: claimAmountCents > 100000 ? 'critical' : claimAmountCents > 25000 ? 'high' : 'medium',
          title: `Dispute: ${type}`,
          description: reason,
          claimAmount: claimAmountCents ? claimAmountCents / 100 : undefined,
          // Only accept internal evidence paths (from our upload endpoint).
          // Reject javascript:/data:/external URLs — stored-XSS / phishing vector.
          evidenceUrls: Array.isArray(evidenceUrls)
            ? evidenceUrls.filter((u) => typeof u === 'string' && /^\/documents\/[A-Za-z0-9._/-]+$/.test(u)).slice(0, 20)
            : [],
          status: 'open',
          notes: evidence ? [{ content: evidence, author: userId, authorRole: exRole, createdAt: new Date() }] : [],
        });
        exceptionId = createdException._id;
      } catch (exErr) {
        console.error('Failed to create exception for dispute (non-fatal):', exErr);
      }

      // The payment record is left as it is: it must keep saying where the money really is
      // (held, or already paid out). The freeze is the load being "disputed", which blocks release.

      // Notify the other party
      const otherParty = isShipper ? load.acceptedBy : load.postedBy;
      if (otherParty) {
        notifyUserSafe(otherParty, {
          type: 'dispute_filed',
          title: 'Dispute Filed on Your Load',
          body: `A ${type} dispute has been filed on "${load.title}": ${reason}${claimAmountCents ? ` — Claim: $${(claimAmountCents / 100).toFixed(2)}` : ''}`,
          link: role === 'shipper' ? '/dashboard/carrier/my-loads' : '/dashboard/shipper/loads',
          metadata: { loadId: load._id },
        });
      }

      // System message in chat
      try {
        const Message = require('../../models/Message');
        await Message.create({
          channelType: 'load_thread',
          channelId: `load_${load._id}`,
          sender: null,
          content: `⚠ Dispute filed by ${role}: "${reason}". Payment is on hold until an admin decides it.${claimAmountCents ? ` Claim: $${(claimAmountCents / 100).toFixed(2)}.` : ''}`,
          messageType: 'system',
          readBy: [],
        });
      } catch { /* non-critical */ }

      res.json({
        message: 'Dispute filed. Payment is on hold until an admin decides it.',
        loadStatus: 'disputed',
        disputeType: type,
        claimAmountCents,
        // Lets the client attach evidence files (POST /exceptions/:id/evidence)
        exceptionId,
      });
    } catch (err) {
      console.error('Error filing dispute:', err);
      res.status(500).json({ error: 'Server error' });
    }
  });

  // ── PUT /:id/resolve — Admin resolves a dispute ───────────────────────────
  router.put('/:id/resolve', auth, async (req, res) => {
    try {
      if (req.user.role !== 'admin') {
        return res.status(403).json({ error: 'Admin only' });
      }

      const load = await Load.findById(req.params.id);
      if (!load) return res.status(404).json({ error: 'Load not found' });
      if (load.status !== 'disputed') {
        return res.status(409).json({ error: 'Load is not in disputed status' });
      }

      const { resolution, carrierPayoutPercent } = req.body;
      const notes = typeof req.body.notes === 'string' ? req.body.notes.trim().slice(0, 1000) : '';
      if (carrierPayoutPercent !== undefined && !(Number.isInteger(carrierPayoutPercent) && carrierPayoutPercent >= 0 && carrierPayoutPercent <= 100)) {
        return res.status(400).json({ error: 'carrierPayoutPercent must be a whole number from 0 to 100' });
      }
      // resolution: 'carrier_fault', 'shipper_fault', 'split', 'dismissed'
      if (!['carrier_fault', 'shipper_fault', 'split', 'dismissed'].includes(resolution)) {
        return res.status(400).json({ error: 'resolution must be: carrier_fault, shipper_fault, split, or dismissed' });
      }

      // Resolve the load status
      const result = await transitionLoadStatus(
        load._id,
        'disputed',
        'resolved',
        {
          disputeResolution: resolution,
          disputeResolvedAt: new Date(),
          disputeResolvedBy: req.user.userId,
          disputeNotes: notes,
          disputeCarrierPayoutPercent: carrierPayoutPercent ?? (resolution === 'shipper_fault' || resolution === 'dismissed' ? 100 : resolution === 'carrier_fault' ? 0 : 50),
        },
        req.user.userId,
        `Dispute resolved: ${resolution}`
      );

      if (!result.success) {
        return res.status(409).json({ error: result.error });
      }

      const payoutPercent = carrierPayoutPercent ?? (resolution === 'shipper_fault' || resolution === 'dismissed' ? 100 : resolution === 'carrier_fault' ? 0 : 50);

      // Trust score adjustments
      const { adjustScore } = require('../../services/trustScoreService');
      if (resolution === 'carrier_fault') {
        adjustScore(load.acceptedBy, 'dispute_carrier_fault', -10).catch(() => {});
      } else if (resolution === 'shipper_fault') {
        adjustScore(load.postedBy, 'dispute_shipper_fault', -5).catch(() => {});
      }
      // Dismissed = no penalty, resolved cleanly
      if (resolution === 'dismissed') {
        adjustScore(load.acceptedBy, 'dispute_dismissed_cleared', 2).catch(() => {});
      }

      // Charge the carrier's share of the card hold. Does nothing when payments are off or the load
      // has no hold; the decision and the split are recorded above either way. A decision that could
      // not move the money must reach a person: the load is resolved, so nothing retries it.
      const settle = await require('../../services/freightPayment').settleDispute(load._id, payoutPercent)
        .catch((e) => ({ ok: false, code: 'error', error: e.message }));
      // 'not_in_escrow' has already told the admins when the money had moved.
      if (!settle.ok && !['stripe_unavailable', 'no_escrow', 'not_in_escrow'].includes(settle.code)) {
        console.warn('[resolve] the dispute decision was not paid:', settle.code, settle.error);
        await notifyAdmins({
          type: 'payment:dispute_settlement_failed',
          title: 'A dispute was decided but the money did not move',
          body: `Load ${load._id}: the carrier's ${payoutPercent}% was not charged (${settle.error || settle.code}). The card hold is still open; settle it in Stripe.`,
          link: '/dashboard/admin/ops-desk',
          metadata: { loadId: String(load._id), payoutPercent, priority: 'high' },
        });
      }

      // Notify both parties
      const resolutionLabel = {
        carrier_fault: 'Carrier at fault',
        shipper_fault: 'Shipper at fault',
        split: 'Split decision',
        dismissed: 'Dispute dismissed',
      };
      const moneyNote = `The carrier is paid ${payoutPercent}% of the freight charge${payoutPercent < 100 ? '; the rest is not charged to the shipper' : ''}.`;

      // The issue this dispute opened is decided with it.
      await require('../../models/Exception').updateMany(
        { loadId: load._id, status: { $in: ['open', 'investigating'] }, title: /^Dispute: / },
        { $set: { status: 'resolved', resolvedAt: new Date(), resolution: `${resolutionLabel[resolution]}. ${moneyNote}` } },
      ).catch((e) => console.error('[resolve] closing the dispute issue failed (non-fatal):', e.message));

      [load.postedBy, load.acceptedBy].filter(Boolean).forEach(uid => {
        notifyUserSafe(uid, {
          type: 'dispute_resolved',
          title: 'Dispute Resolved',
          body: `"${load.title}": ${resolutionLabel[resolution]}. ${moneyNote}${notes ? ` ${notes}` : ''}`,
          link: String(uid) === String(load.postedBy) ? '/dashboard/shipper/loads' : '/dashboard/carrier/my-loads',
          metadata: { loadId: load._id, resolution, payoutPercent },
        });
      });

      res.json({
        message: `Dispute resolved: ${resolution}`,
        resolution,
        carrierPayoutPercent: payoutPercent,
        trustScoreAdjustment: resolution === 'carrier_fault' ? -10 : resolution === 'shipper_fault' ? -5 : resolution === 'dismissed' ? 2 : 0,
      });
    } catch (err) {
      console.error('Error resolving dispute:', err);
      res.status(500).json({ error: 'Server error' });
    }
  });
};
