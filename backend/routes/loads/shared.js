// Helpers the load route files share. Built once per server with the socket server (io).
const Load = require('../../models/Load');
const User = require('../../models/User');
const { generateRateConfirmation, generateBOL } = require('../../utils/pdfGenerator');
const StatusHistory = require('../../models/StatusHistory');
const { notifyAdmins } = require('../../utils/notifyUser');
const { carrierCanSeeLoad } = require('../../services/loadVisibility');
const { haversineMiles, round } = require('../../utils/geo');
const { estimateEconomics } = require('../../utils/loadEconomics');

module.exports = (io) => {
  const TERMS_CHANGED = { error: 'This load was changed by the shipper. Review the new details before accepting.', code: 'TERMS_CHANGED' };

  // ── Authorization helpers ──────────────────────────────────────────────────
  // The company (owner id) that the acting account belongs to. Sub-accounts
  // (dispatcher/driver) resolve to their owner; owners resolve to themselves.
  function companyOf(req) {
    return req.user.companyOwnerId || req.user.userId;
  }
  // A "party" is the posting shipper company, the accepting carrier company, or an
  // admin — compared at the COMPANY level so sub-accounts are recognized.
  function isLoadParty(load, req) {
    if (req.user.role === 'admin') return true;
    const cid = companyOf(req);
    return load.postedBy?.toString() === cid || load.acceptedBy?.toString() === cid;
  }
  // Carriers may additionally browse OPEN loads they could accept from the board.
  // Returns null when allowed, else the HTTP error to send. A first-look (preferred)
  // load hidden from this carrier answers 404 so its existence is not revealed.
  async function browseDenial(load, req) {
    if (isLoadParty(load, req)) return null;
    if (req.user.role === 'carrier' && load.status === 'open') {
      return (await carrierCanSeeLoad(load, companyOf(req))) ? null : { status: 404, error: 'Load not found' };
    }
    return { status: 403, error: 'Forbidden' };
  }

  // Release an in-escrow authorization hold when a load is cancelled. The escrow
  // uses manual capture, so the funds are only AUTHORIZED — the correct action is
  // to cancel the PaymentIntent (which frees the hold on the shipper's card), not
  // to mark a refund of money that was never captured. Also clears the load's
  // escrow flags so a reopened load starts clean. Returns true if a hold existed.
  async function releaseEscrowHold(loadId, reason) {
    const Payment = require('../../models/Payment');
    // 'pending' too: a payment the shipper started but never confirmed must not linger, or the next booking of this
    // load would pick it up with the old carrier and the old amount.
    const payment = await Payment.findOne({ loadId, status: { $in: ['pending', 'in_escrow'] } });
    if (!payment) return false;
    const wasHeld = payment.status === 'in_escrow';

    if (process.env.STRIPE_SECRET_KEY && payment.stripePaymentIntentId) {
      try {
        const escrowService = require('../../services/escrowService');
        await escrowService.cancelHold(payment.stripePaymentIntentId, reason);
      } catch (holdErr) {
        // The hold may still be live on the shipper's card. Do NOT record it as cancelled: leave the payment as it
        // is and tell the admins, so the record never says money was freed when it was not.
        console.error('[cancel] Stripe hold cancel failed:', holdErr.message);
        notifyAdmins({
          type: 'payment:hold_cancel_failed',
          title: 'A payment hold could not be cancelled',
          body: `Load ${loadId}: the hold on the shipper's card was not released automatically. Cancel it in Stripe.`,
          link: '/dashboard/admin/ledger',
          metadata: { loadId: String(loadId), paymentId: String(payment._id), priority: 'high' },
        }).catch(() => {});
        return wasHeld;
      }
    }

    payment.status = 'cancelled';
    payment.refundedAt = new Date();
    await payment.save();

    try {
      await Load.updateOne({ _id: loadId }, { $set: { escrowFunded: false, escrowPaymentIntentId: null } });
    } catch (_) { /* non-critical */ }

    return true;
  }

  // A carrier-fault drop of an ACCEPTED load (already moved to 'cancelled' + cascaded): re-post it for the
  // shipper. 'cancelled' -> 'open' is NOT a valid state-machine transition, so this is one atomic update
  // plus a manual StatusHistory entry. Clears the acceptance fingerprint, driver, rate-con and escrow flags
  // so the relisted load is clean for the next carrier (the Load hooks clear pickup code, risk state and
  // archive evidence). Releases the escrow hold (authorization only, manual capture). Returns escrowRefunded.
  async function reopenAfterCarrierDrop(load, actorId, historyNote, escrowReason) {
    await Load.findByIdAndUpdate(load._id, {
      $set: {
        status: 'open',
        acceptedBy: null,
        assignedTruckId: null,
        acceptanceFingerprint: null,
        assignedDriverId: null,
        assignedDriverName: null,
        cancelledBy: null,
        cancelledByRole: null,
        cancelReason: null,
        cancelledAt: null,
        paymentAssured: false,
        escrowFunded: false,
        escrowPaymentIntentId: null,
        'documents.rateConfirmation': null,
      },
    });
    StatusHistory.record('load', load._id, 'cancelled', 'open', actorId, historyNote).catch(() => {});
    try {
      return await releaseEscrowHold(load._id, escrowReason);
    } catch { return false; /* non-critical */ }
  }

  // When a load is cancelled, terminate the records that hang off it so carriers
  // and shippers don't see live bids/appointments/trip stops on a dead load.
  async function cancelLoadCascade(loadId) {
    try {
      const Bid = require('../../models/Bid');
      await Bid.updateMany(
        { loadId, status: { $in: ['pending', 'countered', 'accepted'] } },
        { $set: { status: 'rejected' } }
      );
    } catch (e) { console.error('[cancel cascade] bids failed (non-fatal):', e.message); }
    try {
      const Appointment = require('../../models/Appointment');
      // Appointment has no top-level status: each leg (pickup/delivery) carries its own. Cancel only
      // legs that are still live; 'missed' and already 'cancelled' legs are history and stay as they are.
      for (const leg of ['pickup', 'delivery']) {
        await Appointment.updateMany(
          { load: loadId, [`${leg}.status`]: { $in: ['pending', 'confirmed', 'rescheduled'] } },
          { $set: { [`${leg}.status`]: 'cancelled' }, $push: { history: { action: 'cancelled', type: leg, notes: 'Load cancelled or released', timestamp: new Date() } } }
        );
      }
    } catch (e) { console.error('[cancel cascade] appointments failed (non-fatal):', e.message); }
    try {
      const Trip = require('../../models/Trip');
      await Trip.updateMany(
        { loads: loadId, status: { $in: ['planned', 'active'] } },
        { $pull: { loads: loadId } }
      );
    } catch (e) { console.error('[cancel cascade] trips failed (non-fatal):', e.message); }
  }

  // ── Helper: auto-generate Rate Confirmation (non-blocking) ─────────────────
  async function autoGenerateRateCon(loadId, carrierId, shipperId) {
    try {
      const [load, carrier, shipper] = await Promise.all([
        Load.findById(loadId),
        User.findById(carrierId).select('name email companyName mcNumber dotNumber verification'),
        User.findById(shipperId).select('name email companyName'),
      ]);
      if (!load || !carrier || !shipper) return;
      const filePath = await generateRateConfirmation(load, carrier, shipper);
      await Load.findByIdAndUpdate(loadId, { 'documents.rateConfirmation': filePath });
      try { io.to(`user_${carrierId}`).emit('doc:generated', { loadId, type: 'rateConfirmation', path: filePath }); } catch (_) {}
      try { io.to(`user_${shipperId}`).emit('doc:generated', { loadId, type: 'rateConfirmation', path: filePath }); } catch (_) {}
    } catch (err) {
      console.error('[RateCon] Auto-generate failed (non-fatal):', err.message);
    }
  }

  // ── Helper: auto-generate Bill of Lading on delivery (non-blocking) ────────
  async function autoGenerateBOL(loadId) {
    try {
      const load = await Load.findById(loadId);
      // Always (re)generate on delivery: a pickup-signed BOL must be refreshed so
      // it embeds deliveredAt + the delivery/consignee signature. Idempotent —
      // overwrites the same <id>-bol.pdf.
      if (!load) return;
      const [carrier, shipper] = await Promise.all([
        load.acceptedBy ? User.findById(load.acceptedBy).select('name email companyName mcNumber dotNumber verification') : null,
        load.postedBy ? User.findById(load.postedBy).select('name email companyName') : null,
      ]);
      if (!carrier || !shipper || typeof generateBOL !== 'function') return;
      const filePath = await generateBOL(load, carrier, shipper);
      await Load.findByIdAndUpdate(loadId, { 'documents.bol': filePath });
      try { io.to(`user_${load.acceptedBy}`).emit('doc:generated', { loadId, type: 'bol', path: filePath }); } catch (_) {}
      try { io.to(`user_${load.postedBy}`).emit('doc:generated', { loadId, type: 'bol', path: filePath }); } catch (_) {}
    } catch (err) {
      console.error('[BOL] Auto-generate failed (non-fatal):', err.message);
    }
  }

  // Trip miles / rate-per-mile (and, for carrier managers, profit) annotation shared by the
  // board list and GET /:id so a load opened from anywhere shows the same figures.
  const annotateTrip = (l, deadheadMiles, wantsEconomics, costPerMileCents) => {
    const hasO = Number.isFinite(l.originLat) && Number.isFinite(l.originLng);
    const hasD = Number.isFinite(l.destinationLat) && Number.isFinite(l.destinationLng);
    // Stored road miles when present; otherwise straight-line (understates driven miles).
    const isRoad = Number.isFinite(l.distanceMiles) && l.distanceMiles > 0;
    let tripMiles = null;
    if (isRoad) tripMiles = l.distanceMiles;
    else if (hasO && hasD) {
      tripMiles = round(haversineMiles(l.originLat, l.originLng, l.destinationLat, l.destinationLng), 0);
    }
    const milesBasis = tripMiles == null ? null : isRoad ? 'road' : 'straight_line';
    const rateCents = Number.isInteger(l.rateCents) ? l.rateCents
      : typeof l.rate === 'number' ? Math.round(l.rate * 100) : null;
    // Same cents and same miles as the economics block below.
    const ratePerMile =
      rateCents > 0 && tripMiles && tripMiles > 0
        ? round(rateCents / 100 / tripMiles, 2)
        : null;

    const out = { ...l, deadheadMiles, tripMiles, ratePerMile, milesBasis };
    if (wantsEconomics) {
      // Trip miles are road miles when stored, else straight-line (profit optimistic).
      // Deadhead is always straight-line.
      const e = estimateEconomics({ rateCents, tripMiles, deadheadMiles, costPerMileCents });
      out.economics = e && { ...e, rateCents, costPerMileCents, milesBasis, deadheadBasis: e.includesDeadhead ? 'straight_line' : null };
    }
    return out;
  };

  return {
    io,
    TERMS_CHANGED,
    companyOf,
    isLoadParty,
    browseDenial,
    releaseEscrowHold,
    reopenAfterCarrierDrop,
    cancelLoadCascade,
    autoGenerateRateCon,
    autoGenerateBOL,
    annotateTrip,
  };
};
