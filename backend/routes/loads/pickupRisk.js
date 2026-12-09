// When a pickup looks at risk: the carrier's answer, a new window, release to standby carriers.
const { body, param } = require('express-validator');
const auth = require('../../middlewares/authMiddleware');
const validate = require('../../middlewares/validate');
const Load = require('../../models/Load');
const { transitionLoadStatus } = require('../../services/loadStateMachine');
const StatusHistory = require('../../models/StatusHistory');
const { notifyUserSafe } = require('../../utils/notifyUser');
const { refreshLoad, messages: pickupRiskMessages, noShowSnapshot, fileNoShowReview } = require('../../jobs/pickupRiskMonitor');
const { MIN_EDIT_LEAD_MS, PROPOSAL_TTL_MS } = require('../../services/pickupRiskService').CONSTANTS;

module.exports = (router, shared) => {
  const { companyOf, reopenAfterCarrierDrop, cancelLoadCascade } = shared;

  // ========================================================================
  //  PICKUP NO-SHOW PREDICTION — carrier response + shipper release
  //  Risk state is written by jobs/pickupRiskMonitor. Nothing here cancels or
  //  penalizes automatically: the carrier answers, the shipper decides, and a
  //  suspected no-show goes to an admin (ReviewQueue) — never to the trust score.
  // ========================================================================
  const RELEASE_LABEL = {
    no_show: 'predicted no-show (truck never arrived at pickup)',
    late_certain: 'predicted lateness (truck cannot reach pickup in time)',
    carrier_declined: 'the carrier saying it cannot make the pickup',
  };

  // POST /api/loads/:id/pickup-confirm  { status: 'on_my_way' | 'cannot_make_it' }  — booked carrier company only
  router.post('/:id/pickup-confirm', auth, param('id').isMongoId(), body('status').isIn(['on_my_way', 'cannot_make_it']), validate, async (req, res) => {
    try {
      if (req.user.role !== 'carrier') return res.status(403).json({ error: 'Only the booked carrier can respond' });
      const load = await Load.findById(req.params.id).select('status acceptedBy postedBy title pickupRisk.carrierConfirmation');
      if (!load) return res.status(404).json({ error: 'Load not found' });
      if (String(load.acceptedBy) !== companyOf(req)) return res.status(403).json({ error: 'Only the booked carrier can respond' });
      if (load.status !== 'accepted') return res.status(409).json({ error: 'Pickup confirmation is only possible while the load is booked and awaiting pickup' });

      const { status } = req.body;
      const prev = load.pickupRisk?.carrierConfirmation?.status;
      const w = await Load.updateOne(
        { _id: load._id, status: 'accepted', acceptedBy: load.acceptedBy },
        { $set: { 'pickupRisk.carrierConfirmation': { status, at: new Date(), by: req.user.userId } } }
      );
      if (!w.matchedCount) return res.status(409).json({ error: 'Load is no longer booked to you' });
      StatusHistory.record('load', load._id, 'accepted', 'accepted', req.user.userId,
        status === 'on_my_way' ? 'Carrier confirmed: on the way to pickup' : 'Carrier said it cannot make the pickup',
        { event: 'pickup_confirmation', status }).catch(() => {});

      // Re-evaluate now; the carrier just answered, so never notify them about their own answer.
      const out = await refreshLoad(load._id, { carrier: true });
      if (status === 'cannot_make_it' && prev !== 'cannot_make_it' && !(out && out.notified)) {
        // The at-risk level was already announced earlier, so refreshLoad stayed quiet: tell the shipper explicitly.
        const full = await Load.findById(load._id).select('title origin pickupFacilityName pickupAddress pickupTimeWindow bookedWindow');
        const m = pickupRiskMessages(full, { level: 'at_risk', reason: 'carrier_declined', detail: {} });
        await notifyUserSafe(load.postedBy, { ...m.shipper, link: '/dashboard/shipper/loads', metadata: { loadId: String(load._id), level: 'at_risk', reason: 'carrier_declined' } });
      }
      const fresh = await Load.findById(load._id).select('pickupRisk').lean();
      res.json({ success: true, pickupRisk: fresh?.pickupRisk || null });
    } catch (err) {
      console.error('[pickup-confirm] failed:', err.message);
      res.status(500).json({ error: 'Server error' });
    }
  });

  // POST /api/loads/:id/pickup-window-response  { accept: boolean } — booked carrier company only (owner/dispatcher/driver)
  // Accepting makes the shipper's proposed window the new agreed window (and resets pickup risk state); declining
  // leaves the agreed window untouched. Both sides are notified.
  router.post('/:id/pickup-window-response', auth, param('id').isMongoId(), body('accept').isBoolean().toBoolean(), validate, async (req, res) => {
    try {
      if (req.user.role !== 'carrier') return res.status(403).json({ error: 'Only the booked carrier can respond' });
      const load = await Load.findById(req.params.id).select('status acceptedBy postedBy title pickupWindowChange');
      if (!load) return res.status(404).json({ error: 'Load not found' });
      if (String(load.acceptedBy) !== companyOf(req)) return res.status(403).json({ error: 'Only the booked carrier can respond' });
      const ch = load.pickupWindowChange;
      if (load.status !== 'accepted' || ch?.status !== 'pending') return res.status(409).json({ error: 'There is no pending pickup time change for this load' });

      const accept = req.body.accept === true;
      const now = new Date();
      // Re-validate at acceptance: a stale proposal, or one whose start is now past / inside the lead time, expires.
      if (accept && (now.getTime() - new Date(ch.proposedAt).getTime() > PROPOSAL_TTL_MS || new Date(ch.proposedStart).getTime() < now.getTime() + MIN_EDIT_LEAD_MS)) {
        await Load.updateOne({ _id: load._id, 'pickupWindowChange.status': 'pending' }, { $set: { 'pickupWindowChange.status': 'expired', 'pickupWindowChange.respondedAt': now }, $push: { pickupWindowHistory: { $each: [{ role: 'system', action: 'expired', start: ch.proposedStart, end: ch.proposedEnd }], $slice: -50 } } });
        return res.status(409).json({ error: 'This proposal has expired. Ask the shipper to send a new pickup time.' });
      }
      const set = { 'pickupWindowChange.status': accept ? 'accepted' : 'declined', 'pickupWindowChange.respondedAt': now, 'pickupWindowChange.respondedBy': req.user.userId };
      const upd = { $set: set, $push: { pickupWindowHistory: { $each: [{ by: req.user.userId, role: req.user.role, action: accept ? 'accepted' : 'declined', start: ch.proposedStart, end: ch.proposedEnd }], $slice: -50 } } };
      if (accept) {
        set['pickupTimeWindow.start'] = ch.proposedStart; set['pickupTimeWindow.end'] = ch.proposedEnd;
        set.bookedWindow = { start: ch.proposedStart, end: ch.proposedEnd };
        upd.$unset = { pickupRisk: 1 }; // new agreed time = new risk question (monitor re-evaluates)
      }
      const w = await Load.updateOne({ _id: load._id, status: 'accepted', acceptedBy: load.acceptedBy, 'pickupWindowChange.status': 'pending',
        'pickupWindowChange.proposedStart': ch.proposedStart, 'pickupWindowChange.proposedEnd': ch.proposedEnd }, upd);
      if (!w.matchedCount) return res.status(409).json({ error: 'The proposal changed or the load is no longer booked to you' });
      StatusHistory.record('load', load._id, 'accepted', 'accepted', req.user.userId,
        accept ? 'Carrier accepted the proposed pickup time' : 'Carrier declined the proposed pickup time', { event: 'pickup_window_response', accept }).catch(() => {});
      await notifyUserSafe(load.postedBy, {
        type: accept ? 'pickup:window_change_accepted' : 'pickup:window_change_declined',
        title: accept ? 'Carrier accepted the new pickup time' : 'Carrier declined the new pickup time',
        body: accept ? `The carrier accepted the new pickup time for "${load.title}".` : `The carrier declined the proposed pickup time for "${load.title}". The originally agreed window still applies.`,
        link: '/dashboard/shipper/loads', metadata: { loadId: String(load._id) },
      });
      const fresh = await Load.findById(load._id).select('pickupTimeWindow bookedWindow pickupWindowChange').lean();
      res.json({ success: true, pickupTimeWindow: fresh.pickupTimeWindow, pickupWindowChange: fresh.pickupWindowChange });
    } catch (err) {
      console.error('[pickup-window-response] failed:', err.message);
      res.status(500).json({ error: 'Server error' });
    }
  });

  // GET /api/loads/:id/standby — how many standby carriers a release would notify (shipper company or admin)
  router.get('/:id/standby', auth, param('id').isMongoId(), validate, async (req, res) => {
    try {
      const load = await Load.findById(req.params.id);
      if (!load) return res.status(404).json({ error: 'Load not found' });
      if (req.user.role !== 'admin' && !(req.user.role === 'shipper' && String(load.postedBy) === companyOf(req))) return res.status(403).json({ error: 'Forbidden' });
      res.json({ count: (await require('../../services/standbyService').currentStandby(load)).length });
    } catch (err) {
      console.error('[standby] count failed:', err.message);
      res.status(500).json({ error: 'Server error' });
    }
  });

  // POST /api/loads/:id/release-to-standby  { reason: 'no_show' | 'late_certain' | 'carrier_declined' }
  // Shipper company or admin. Re-evaluates first (the stored state can be minutes old), then reuses the
  // carrier-fault cancel path: transition -> cancelLoadCascade -> reopenAfterCarrierDrop.
  router.post('/:id/release-to-standby', auth, param('id').isMongoId(), body('reason').isIn(Object.keys(RELEASE_LABEL)), validate, async (req, res) => {
    try {
      if (!['shipper', 'admin'].includes(req.user.role)) return res.status(403).json({ error: 'Forbidden' });
      const base = await Load.findById(req.params.id).select('postedBy status');
      if (!base) return res.status(404).json({ error: 'Load not found' });
      if (req.user.role !== 'admin' && String(base.postedBy) !== companyOf(req)) return res.status(403).json({ error: 'Forbidden' });
      if (base.status !== 'accepted') return res.status(409).json({ error: 'Only a booked load awaiting pickup can be released' });

      await refreshLoad(base._id, { all: true }); // fresh truth: an arrival since the last run must cancel the release
      const load = await Load.findById(base._id);
      if (!load || load.status !== 'accepted' || !load.acceptedBy) return res.status(409).json({ error: 'Load is no longer awaiting pickup' });
      const { reason } = req.body;
      if (reason !== 'carrier_declined' && load.pickupWindowChange?.status === 'pending') {
        return res.status(409).json({ error: 'A pickup time change you proposed is waiting for the carrier. Until it is accepted the carrier is judged on the agreed window; withdraw the proposal (re-send the agreed window) to release on it.' });
      }
      const level = load.pickupRisk?.level;
      const allowed = reason === 'carrier_declined' ? load.pickupRisk?.carrierConfirmation?.status === 'cannot_make_it' : level === reason;
      if (!allowed) return res.status(409).json({ error: 'Release is not allowed: the pickup risk does not support this reason right now', level: level || null });

      const carrierId = load.acceptedBy;
      // Snapshot BEFORE the release: un-booking clears the location, window and booking the evidence is read from.
      const snapshot = reason === 'no_show' ? await noShowSnapshot(load._id, { releasedByRole: req.user.role }) : null;
      const lateMin = load.pickupRisk?.detail?.minutesLateEstimate;
      const label = reason === 'late_certain' && lateMin ? `${RELEASE_LABEL[reason]}, est. ${lateMin} min late` : RELEASE_LABEL[reason];
      const userId = req.user.userId;

      const t = await transitionLoadStatus(load._id, 'accepted', 'cancelled',
        { cancelledBy: userId, cancelledByRole: req.user.role, cancelReason: `released_to_standby:${reason}`, cancelledAt: new Date() },
        userId, `Released by ${req.user.role} after ${label}`);
      if (!t.success) return res.status(409).json({ error: t.error });
      await cancelLoadCascade(load._id);
      const escrowRefunded = await reopenAfterCarrierDrop(load, userId, `Released to standby carriers by ${req.user.role} after ${label}`, `released_to_standby:${reason}`);

      // No automatic trust score change, whatever the reason: a person decides. A suspected no-show is filed for
      // admin review with the evidence summary (times and distances only, never coordinates).
      let reviewFiled = false;
      if (snapshot) {
        try { await fileNoShowReview(snapshot, carrierId); reviewFiled = true; } catch (e) { console.error('[release-to-standby] review item failed:', e.message); }
      }
      const CONTEST = `To respond or contest this, email support@freightconnect.com (or use the Contact page) and quote load ${load._id}. Disputes cannot be filed on a load that is open again.`;
      await notifyUserSafe(carrierId, {
        type: 'pickup:released',
        title: 'Load released by the shipper',
        body: `The shipper released "${load.title}" after ${label}. No automatic change was made to your trust score.`
          + (reviewFiled ? ' Because the shipper reported a suspected no-show, this case may be reviewed by FreightConnect staff.' : '')
          + ` ${CONTEST}`,
        link: '/dashboard/carrier/my-loads',
        metadata: { loadId: String(load._id), reason },
      });
      try {
        await require('../../models/Message').create({ channelType: 'load_thread', channelId: `load_${load._id}`, sender: null, messageType: 'system', readBy: [],
          content: `Load released to standby carriers by the shipper after ${label}.` });
      } catch { /* non-critical */ }
      const standbyNotified = await require('../../services/standbyService').notifyStandby(load);

      res.json({ message: 'Load released and re-posted.', loadStatus: 'open', reason, standbyNotified, reviewFiled, escrowRefunded });
    } catch (err) {
      console.error('[release-to-standby] failed:', err.message);
      res.status(500).json({ error: 'Server error' });
    }
  });
};
