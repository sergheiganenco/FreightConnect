// Disputes: either side files one, an admin resolves it.
const auth = require('../../middlewares/authMiddleware');
const Load = require('../../models/Load');
const { transitionLoadStatus } = require('../../services/loadStateMachine');
const { notifyUserSafe } = require('../../utils/notifyUser');

module.exports = (router, shared) => {
  // ========================================================================
  //  DISPUTE FLOW — When things go wrong during/after transit
  //
  //  Real-world scenarios:
  //    - Cargo damaged during transit → carrier liable
  //    - Shipper claims short delivery → weigh/count dispute
  //    - Carrier claims incorrect freight description → overweight, hazmat undisclosed
  //    - Payment dispute → shipper won't release escrow
  //
  //  Flow:
  //    1. Either party files dispute → load status = 'disputed', escrow frozen
  //    2. Both parties can add evidence (notes, photos via exceptions)
  //    3. Admin reviews and resolves:
  //       - "carrier_fault" → escrow refunded to shipper (full or partial)
  //       - "shipper_fault" → escrow released to carrier
  //       - "split" → partial refund + partial release
  //       - "dismissed" → escrow released to carrier (no fault found)
  // ========================================================================

  router.put('/:id/dispute', auth, async (req, res) => {
    try {
      const load = await Load.findById(req.params.id);
      if (!load) return res.status(404).json({ error: 'Load not found' });

      const userId = req.user.userId;
      const role   = req.user.role;
      const { reason, type, claimAmountCents, evidence, evidenceUrls } = req.body;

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
          disputeType: type || 'general',
          disputeClaimCents: claimAmountCents || 0,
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
          type: EX_TYPE[type] || 'dispute',
          severity: claimAmountCents > 100000 ? 'critical' : claimAmountCents > 25000 ? 'high' : 'medium',
          title: `Dispute: ${type || 'general'}`,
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
          body: `A ${type || 'general'} dispute has been filed on "${load.title}": ${reason}${claimAmountCents ? ` — Claim: $${(claimAmountCents / 100).toFixed(2)}` : ''}`,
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
          content: `⚠ Dispute filed by ${role}: "${reason}". Escrow is frozen until resolution.${claimAmountCents ? ` Claim: $${(claimAmountCents / 100).toFixed(2)}.` : ''}`,
          messageType: 'system',
          readBy: [],
        });
      } catch { /* non-critical */ }

      res.json({
        message: 'Dispute filed successfully. Escrow has been frozen pending resolution.',
        loadStatus: 'disputed',
        disputeType: type || 'general',
        claimAmountCents: claimAmountCents || 0,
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

      const { resolution, notes, carrierPayoutPercent } = req.body;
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
          disputeNotes: notes || '',
          disputeCarrierPayoutPercent: carrierPayoutPercent ?? (resolution === 'shipper_fault' || resolution === 'dismissed' ? 100 : resolution === 'carrier_fault' ? 0 : 50),
        },
        req.user.userId,
        `Dispute resolved: ${resolution}`
      );

      if (!result.success) {
        return res.status(409).json({ error: result.error });
      }

      // Handle escrow based on resolution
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

      // Execute the escrow money movement per the payout split. DORMANT until
      // Stripe is configured AND the load has a funded escrow — otherwise a
      // no-op (the decision + payout% are still recorded above).
      try {
        const escrowService = require('../../services/escrowService');
        const settle = await escrowService.settleDisputeResolution(load._id, payoutPercent);
        if (settle && settle.ok === false && !['stripe_unavailable', 'no_escrow'].includes(settle.code)) {
          console.warn('[resolve] escrow settlement:', settle.code, settle.error);
        }
      } catch (e) {
        console.error('[resolve] escrow settlement failed (non-fatal):', e.message);
      }

      // Notify both parties
      const resolutionLabel = {
        carrier_fault: 'Carrier at fault — escrow refunded to shipper',
        shipper_fault: 'Shipper at fault — escrow released to carrier',
        split: `Split decision — carrier receives ${payoutPercent}%`,
        dismissed: 'Dispute dismissed — escrow released to carrier',
      };

      [load.postedBy, load.acceptedBy].filter(Boolean).forEach(uid => {
        notifyUserSafe(uid, {
          type: 'dispute_resolved',
          title: 'Dispute Resolved',
          body: `"${load.title}": ${resolutionLabel[resolution]}. ${notes || ''}`,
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
