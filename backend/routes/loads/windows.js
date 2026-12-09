// Changing the pickup or delivery time window.
const { body } = require('express-validator');
const auth = require('../../middlewares/authMiddleware');
const validate = require('../../middlewares/validate');
const Load = require('../../models/Load');
const { notifyUserSafe } = require('../../utils/notifyUser');
const { voidBidsAfterChange } = require('../../services/loadPostingService');
const { versionIs } = require('../../services/bookingGuard');
const { MIN_EDIT_LEAD_MS, FALLBACK_WINDOW_MS } = require('../../services/pickupRiskService').CONSTANTS;

module.exports = (router, shared) => {
  // Window bounds must be strict ISO-8601 date-times WITH a zone (no "2026-13-45", "tomorrow" or zone-less local times);
  // the handlers persist the parsed Date, never the raw string that was validated.
  const isoWindowDate = (f) => body(f).isISO8601({ strict: true, strictSeparator: true }).matches(/T.*(Z|[+-]\d{2}(:?\d{2})?)$/i)
    .withMessage(`${f} must be an ISO-8601 date-time with a timezone, e.g. 2026-06-01T14:00:00Z`);

  // Null-safe epoch ms for a window bound: null/undefined/''/invalid -> NaN. `new Date(null).getTime()` is 0, which
  // would pass Number.isFinite and make "not earlier than the existing bound" trivially true against a missing bound.
  const boundMs = (d) => { const t = d == null || d === '' ? NaN : new Date(d).getTime(); return Number.isFinite(t) ? t : NaN; };
  // The state a window edit was validated against: the write only lands if the load is still exactly that
  // (a pickup, cancel or re-booking in between must not let an edit through).
  const loadStateGuard = (load) => ({ _id: load._id, status: load.status, acceptedBy: load.acceptedBy || null, bookedAt: load.bookedAt || null, termsVersion: versionIs(load.termsVersion || 1) });
  const WINDOW_CHANGED = { error: 'The load changed — reload and try again' };

  // Only the load's shipper company or an admin may change its time windows —
  // windows feed detention billing and on-time scorecards, so this must be locked down.
  function assertWindowEditor(load, req) {
    if (req.user.role === 'admin') return true;
    return load.postedBy?.toString() === (req.user.companyOwnerId || req.user.userId);
  }

  // PUT /api/loads/:id/pickup-window  { start, end }
  // Shipper company or admin. On a BOOKED load (status accepted) the carrier is judged against the window both
  // parties agreed (bookedWindow), so: a more demanding change (earlier start or earlier end) is only PROPOSED
  // (pickupWindowChange, status pending) until the booked carrier accepts it; a lenient change (start and end both
  // not earlier) applies immediately and becomes the new agreed window; re-sending the agreed window withdraws a
  // pending proposal. Loads that are not booked-and-awaiting-pickup keep the old direct-edit behaviour.
  router.put('/:id/pickup-window', auth, isoWindowDate('start'), isoWindowDate('end'), validate, async (req, res) => {
    try {
      const ns = boundMs(req.body.start), ne = boundMs(req.body.end);
      if (ne < ns) return res.status(400).json({ error: 'end must not be before start' });

      const load = await Load.findById(req.params.id);
      if (!load) return res.status(404).json({ error: 'Load not found' });
      if (!assertWindowEditor(load, req)) return res.status(403).json({ error: 'Forbidden' });

      // Once the truck is on its way (or the load is over) the pickup window is a record that on-time stats,
      // detention and disputes are judged on: it is immutable.
      if (!['open', 'accepted'].includes(load.status)) return res.status(409).json({ error: 'The pickup window cannot be changed once the load is picked up, delivered or closed' });

      const oldW = load.pickupTimeWindow || {};
      const booked = load.status === 'accepted' && load.acceptedBy;
      const agreed = booked && load.bookedWindow && load.bookedWindow.start ? load.bookedWindow : oldW; // legacy bookings: current window
      const as = boundMs(agreed.start), aeRaw = boundMs(agreed.end);
      // Latest agreed arrival exactly as the risk evaluator computes it: window end, else start + fallback.
      const ae = Number.isFinite(aeRaw) && aeRaw >= as ? aeRaw : as + FALLBACK_WINDOW_MS;
      const moved = ns !== as || ne !== aeRaw;

      if (booked) {
        const nowMs = Date.now();
        // A pending proposal that nobody answered within the TTL lapses.
        // Past the agreed latest arrival a verdict (no-show / release) may already exist: no edit may rewrite it.
        if (nowMs > ae) return res.status(409).json({ error: 'The pickup deadline has already passed — release or cancel instead' });
        if (moved && ns < nowMs + MIN_EDIT_LEAD_MS) return res.status(400).json({ error: 'The new pickup window must start at least 2 hours from now' });
      }

      // Fail closed: lenient (no consent needed) only when every agreed bound is known and the new window is not earlier.
      const lenient = Number.isFinite(as) && Number.isFinite(ae) && ns >= as && ne >= ae;
      if (booked && moved && !lenient) {
        const w = await Load.updateOne(loadStateGuard(load), { $set: { pickupWindowChange: { proposedStart: new Date(ns), proposedEnd: new Date(ne), proposedAt: new Date(), proposedBy: req.user.userId, status: 'pending' } }, $push: { pickupWindowHistory: { $each: [{ by: req.user.userId, role: req.user.role, action: 'proposed', start: new Date(ns), end: new Date(ne) }], $slice: -50 } } });
        if (!w.matchedCount) return res.status(409).json(WINDOW_CHANGED);
        await notifyUserSafe(load.acceptedBy, {
          type: 'pickup:window_change_proposed',
          title: 'Shipper proposed an earlier pickup time',
          body: `The shipper proposed a new pickup time for "${load.title}". Open the load to see it. It only applies if you accept it; until then you are held to the agreed window.`,
          link: '/dashboard/carrier/my-loads',
          metadata: { loadId: String(load._id) },
        });
        const proposed = await Load.findById(load._id);
        return res.json({ ...proposed.toObject(), windowChangeProposed: true, message: 'Proposed. The agreed pickup window stays in force until the carrier accepts.' });
      }

      const set = { 'pickupTimeWindow.start': new Date(ns), 'pickupTimeWindow.end': new Date(ne) };
      const upd = { $set: set };
      if (moved) upd.$push = { pickupWindowHistory: { $each: [{ by: req.user.userId, role: req.user.role, action: 'changed', start: new Date(ns), end: new Date(ne) }], $slice: -50 } };
      if (booked) {
        set.bookedWindow = { start: new Date(ns), end: new Date(ne) };
        upd.$unset = { pickupWindowChange: 1 }; // a lenient change (or re-sending the agreed window) supersedes/withdraws a pending proposal
      }
      // New pickup time on a booked load = a new risk question. Alerts already sent and an "on my way"
      // given for the OLD time must not suppress the new time, so the whole risk state is cleared (the
      // monitor re-evaluates on its next run and announces afresh).
      const rebook = moved && booked;
      if (rebook) upd.$unset.pickupRisk = 1;
      // On an OPEN load a new window is a change of terms: same rule as PUT /:id (new version, open bids withdrawn).
      const openEdit = load.status === 'open' && moved;
      if (openEdit) set.termsVersion = (load.termsVersion || 1) + 1;
      const w = await Load.updateOne(loadStateGuard(load), upd);
      if (!w.matchedCount) return res.status(409).json(WINDOW_CHANGED);
      if (openEdit) await voidBidsAfterChange({ _id: load._id, title: load.title, termsVersion: set.termsVersion });

      if (rebook) {
        await notifyUserSafe(load.acceptedBy, {
          type: 'pickup:window_changed',
          title: 'Pickup time changed',
          body: `The shipper changed the pickup time for "${load.title}". Open the load to see the new time. Please check you can make it.`,
          link: '/dashboard/carrier/my-loads',
          metadata: { loadId: String(load._id) },
        });
      }

      res.json(await Load.findById(load._id));
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Server error updating window' });
    }
  });

  // PUT /api/loads/:id/delivery-window   { start, end }
  router.put('/:id/delivery-window', auth, isoWindowDate('start'), isoWindowDate('end'), validate, async (req, res) => {
    try {
      const ns = boundMs(req.body.start), ne = boundMs(req.body.end);
      if (ne < ns) return res.status(400).json({ error: 'end must not be before start' });

      const load = await Load.findById(req.params.id);
      if (!load) return res.status(404).json({ error: 'Load not found' });
      if (!assertWindowEditor(load, req)) return res.status(403).json({ error: 'Forbidden' });

      // Once a carrier holds the load, the delivery window is the standard its on-time stats, delay alerts and
      // trust score are judged on: it cannot be tightened (earlier start or end) or edited after delivery.
      if (load.acceptedBy) {
        const o = load.deliveryTimeWindow || {};
        const os = boundMs(o.start), oe = boundMs(o.end);
        const closed = ['delivered', 'disputed', 'resolved', 'cancelled'].includes(load.status);
        // Fail closed: a comparison against a missing bound is false, so "not earlier" cannot be shown without both.
        if (!Number.isFinite(os) || !Number.isFinite(oe)) {
          return res.status(409).json({ error: 'This booked load has no complete delivery window on file, so a delivery deadline cannot be set after booking without the carrier. Delivery windows have no propose/accept flow yet: ask support, or cancel and re-post.' });
        }
        if (closed || ns < os || ne < oe) {
          return res.status(409).json({ error: 'The delivery window of a booked load cannot be made earlier, or changed after delivery. It may only be extended.' });
        }
      }

      const dset = { 'deliveryTimeWindow.start': new Date(ns), 'deliveryTimeWindow.end': new Date(ne) };
      const od = load.deliveryTimeWindow || {};
      const openEdit = load.status === 'open' && (boundMs(od.start) !== ns || boundMs(od.end) !== ne); // change of terms, as in PUT /:id
      if (openEdit) dset.termsVersion = (load.termsVersion || 1) + 1;
      const w = await Load.updateOne(loadStateGuard(load), { $set: dset });
      if (!w.matchedCount) return res.status(409).json(WINDOW_CHANGED);
      if (openEdit) await voidBidsAfterChange({ _id: load._id, title: load.title, termsVersion: dset.termsVersion });

      res.json(await Load.findById(load._id));
    } catch (err) {
      console.error('Error updating delivery window:', err);
      res.status(500).json({ error: 'Server error updating window' });
    }
  });
};
