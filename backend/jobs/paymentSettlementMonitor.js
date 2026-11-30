/**
 * Payment settlement — every 15 minutes, charges the card holds whose window after delivery has passed.
 *
 * A delivered load is not charged at once: the shipper has 48 hours (freightPayment.HOLD_HOURS) to file a
 * dispute. When the window ends, services/freightPayment.settle charges the card and pays the carrier.
 * A disputed load is skipped here; the dispute decision settles it.
 *
 * It then replaces the holds that are getting old (a long haul, a booking made well ahead, a slow
 * dispute), because a card network drops an authorisation after a few days.
 */
const cron = require('node-cron');
const Payment = require('../models/Payment');
const freightPayment = require('../services/freightPayment');

async function runSettlement(now = new Date()) {
  const due = await Payment.find({ status: 'in_escrow', captureAfter: { $lte: now } }).select('_id loadId').limit(200).lean();
  let settled = 0;
  for (const p of due) {
    try {
      const r = await freightPayment.settle(p._id);
      if (r.ok) settled += 1;
      // 'not_delivered' is a disputed or cancelled load, 'no_payout_account' a carrier still to finish setup:
      // both stay as holds and show on the operations desk.
      else if (!['not_delivered', 'stripe_unavailable', 'no_payout_account'].includes(r.code)) {
        console.warn(`[PaymentSettlement] load ${p.loadId}: ${r.code}${r.error ? ` (${r.error})` : ''}`);
      }
    } catch (e) {
      console.error(`[PaymentSettlement] load ${p.loadId} failed:`, e.message);
    }
  }
  return { due: due.length, settled, renewed: await renewOldHolds(now) };
}

async function renewOldHolds(now) {
  const cutoff = new Date(now.getTime() - freightPayment.HOLD_RENEW_DAYS * 24 * 3600 * 1000);
  const old = await Payment.find({
    status: 'in_escrow',
    holdRenewFailedAt: null,
    $or: [{ holdRenewedAt: { $lte: cutoff } }, { holdRenewedAt: null, createdAt: { $lte: cutoff } }],
  }).select('_id loadId').limit(200).lean();
  let renewed = 0;
  for (const p of old) {
    try {
      if ((await freightPayment.renewHold(p._id)).ok) renewed += 1;
    } catch (e) {
      console.error(`[PaymentSettlement] renewing the hold for load ${p.loadId} failed:`, e.message);
    }
  }
  return renewed;
}

function start() {
  cron.schedule('*/15 * * * *', () => runSettlement().catch((e) => console.error('[PaymentSettlement] run failed:', e.message)));
  console.log(`[PaymentSettlement] Scheduled every 15 min (charges ${freightPayment.HOLD_HOURS}h after delivery)`);
}

module.exports = { start, runSettlement };
