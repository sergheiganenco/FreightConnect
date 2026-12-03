/**
 * Extra charges on a load (detention, lumper, cancelled-truck fee): collecting an approved charge from
 * the shipper's saved card, and paying it to the carrier (or owing it to the factor under a notice).
 *
 * Like the freight payment (freightPayment.js), a charge is collected 'direct' when the carrier may be paid:
 * Stripe sends the money to the carrier's own account and the platform never holds it. It is collected to the
 * 'platform' only when a factoring notice is on file or the carrier has no payout account yet.
 * With payments on, nothing is paid or owed out before the shipper's money is in.
 */
const getStripe = require('./stripeClient');
const ledgerService = require('./ledgerService');
const billing = require('./detentionBillingService');
const { resolvePayee } = require('./factoringPaymentRouter');
const { notifyAdmins } = require('../utils/notifyUser');
const Load = require('../models/Load');
const User = require('../models/User');

/** Where a collection goes: the carrier's own Stripe account when the carrier may be paid, else null (platform). */
async function directDestination(carrierId) {
  try {
    if ((await resolvePayee(carrierId)).payTo !== 'carrier') return null;
    const carrier = await User.findById(carrierId).select('stripe.connectAccountId');
    return (carrier && carrier.stripe && carrier.stripe.connectAccountId) || null;
  } catch (e) {
    return null; // unsure who is owed: collect to the platform, where settle holds it
  }
}

/**
 * Collect an approved charge from the shipper's saved card, off-session.
 * Changes nothing on the charge: the caller stores the outcome with recordCollection().
 *
 * Not collected, with a code the caller can act on:
 *   stripe_unavailable (payments off), no_payment_method, no_mandate, held_for_review, card_error.
 *
 * @returns {Promise<{ ok, route?, requiresAction?, status?, clientSecret?, paymentIntentId?, code?, error?, declineCode? }>}
 */
// Recorded as paid outside the platform. offlineRecordedAt is the durable marker: a stale save can overwrite the status, never this.
const paidOffline = (c) => c.shipperPaymentStatus === 'collected_offline' || !!c.offlineRecordedAt;

async function collectAccessorialFromShipper(loadId, chargeId, stripeClient) {
  const stripe = stripeClient || getStripe();
  if (!stripe) return { ok: false, code: 'stripe_unavailable' };

  const load = await Load.findById(loadId).select('postedBy acceptedBy accessorialCharges');
  if (!load) return { ok: false, code: 'not_found', error: 'Load not found' };
  const charge = load.accessorialCharges.id(chargeId);
  if (!charge) return { ok: false, code: 'not_found', error: 'Charge not found' };
  if (paidOffline(charge)) return { ok: false, code: 'collected_offline', error: 'Already paid by the shipper outside the platform' };
  if (charge.shipperPaymentStatus === 'collected') {
    return { ok: true, status: 'collected', paymentIntentId: charge.shipperPaymentIntentId, route: charge.shipperPaymentRoute };
  }
  // Unverified / legacy (null) detention is never auto-collected; it waits for admin confirmation.
  if (!billing.isAutoPayable(charge)) {
    return { ok: false, code: 'held_for_review', error: 'Charge is awaiting manual review: location not verified' };
  }

  const shipper = await User.findById(load.postedBy).select('stripe');
  const customerId = shipper && shipper.stripe && shipper.stripe.customerId;
  const pmId = shipper && shipper.stripe && shipper.stripe.defaultPaymentMethodId;
  const mandateAt = shipper && shipper.stripe && shipper.stripe.accessorialMandate
    && shipper.stripe.accessorialMandate.acceptedAt;
  if (!customerId || !pmId) return { ok: false, code: 'no_payment_method' };
  if (!mandateAt) return { ok: false, code: 'no_mandate' };

  // A retry keeps the route of the first attempt, so it reuses that attempt's payment instead of making a second.
  const destination = charge.shipperPaymentRoute === 'platform' ? null : await directDestination(load.acceptedBy);
  const route = destination ? 'direct' : 'platform';

  try {
    const intent = await stripe.paymentIntents.create({
      amount: charge.amountCents,
      currency: 'usd',
      customer: customerId,
      payment_method: pmId,
      off_session: true,
      confirm: true,
      description: `FREIGHT ${String(charge.type).toUpperCase()}`,
      metadata: { loadId: String(load._id), chargeId: String(chargeId), type: 'accessorial_collect' },
      ...(destination ? { transfer_data: { destination } } : {}),
    }, { idempotencyKey: `accessorial_collect_${chargeId}${destination ? '_direct' : ''}` });

    if (intent.status === 'succeeded') {
      return { ok: true, route, status: 'collected', paymentIntentId: intent.id };
    }
    if (intent.status === 'requires_action') {
      return { ok: false, route, requiresAction: true, status: 'requires_action', clientSecret: intent.client_secret, paymentIntentId: intent.id };
    }
    return { ok: false, route, code: 'unexpected_status', status: 'failed', error: `Unexpected payment status: ${intent.status}`, paymentIntentId: intent.id };
  } catch (err) {
    // Off-session SCA surfaces as a thrown error with the PI attached.
    if (err && err.code === 'authentication_required' && err.raw && err.raw.payment_intent) {
      const pi = err.raw.payment_intent;
      return { ok: false, route, requiresAction: true, status: 'requires_action', clientSecret: pi.client_secret, paymentIntentId: pi.id };
    }
    return { ok: false, code: 'card_error', status: 'failed', error: err.message, declineCode: err.decline_code };
  }
}

/** Store a collection attempt's outcome on the charge. The caller saves the load. */
function recordCollection(charge, collect) {
  if (!collect || !collect.paymentIntentId) return;
  charge.shipperPaymentStatus = collect.ok ? 'collected' : collect.requiresAction ? 'requires_action' : 'failed';
  charge.shipperPaymentIntentId = collect.paymentIntentId;
  if (collect.route) charge.shipperPaymentRoute = collect.route;
}

/** Mark the charge paid to the carrier and write the ledger line. A ledger failure never undoes the payment. */
async function markPaid(load, charge, stripeRef) {
  charge.status = 'paid';
  charge.paidAt = new Date();
  await load.save();
  try {
    await ledgerService.record({
      transactionId: 'accessorial_' + charge._id,
      loadId: load._id,
      entryType: 'accessorial_settle',
      amountCents: charge.amountCents,
      debitAccount: 'accessorial_payable',
      creditAccount: 'carrier_payable',
      description: `Accessorial (${charge.type}) settled for Load ${load._id}`,
      stripeRef: stripeRef || null,
    });
  } catch (e) {
    console.error('[settleAccessorialCharge] ledger record failed:', e.message);
  }
}

/**
 * Pay an approved charge to whoever is owed it. Runs once per charge.
 *   collected direct      → Stripe already paid the carrier; the charge is marked paid
 *   collected to platform → transfer to the carrier, or owed to the factor / held under a notice
 *   payments off          → recorded as paid; the money moves outside the app
 * Returns { ok, direct?, transferId?, redirectedToFactor?, held?, code?, error? }.
 */
async function settleAccessorialCharge(loadId, chargeId) {
  try {
    const load = await Load.findById(loadId);
    if (!load) return { ok: false, error: 'Load not found' };
    const charge = load.accessorialCharges.id(chargeId);
    if (!charge) return { ok: false, error: 'Charge not found' };
    if (charge.status !== 'approved') return { ok: false, error: 'Charge not approved' };
    // Paid outside the platform: the platform never held this money, so it never pays the carrier for it.
    if (paidOffline(charge)) return { ok: false, code: 'collected_offline', error: 'Paid outside the platform; nothing to pay out' };
    // Enforced here, not in callers: unverified / legacy (null) detention is held until an admin confirms it,
    // and a charge whose dwell event was cancelled or belongs to an earlier booking is never paid.
    if (!billing.isAutoPayable(charge)) return { ok: false, held: true, error: 'Charge is awaiting manual review: location not verified' };
    if (!(await billing.chargeEventBillable(load, charge))) return { ok: false, error: 'Dwell event is cancelled or belongs to an earlier booking' };

    const stripe = getStripe();
    const collected = charge.shipperPaymentStatus === 'collected';
    // The platform never fronts a charge: with payments on, the shipper's money comes in first.
    if (stripe && !collected) {
      return { ok: false, code: 'not_collected', error: 'Nothing has been collected from the shipper yet, so nothing was sent.' };
    }

    // Once only: a charge is never paid twice.
    const alreadyProcessed = await ledgerService.markProcessedOnce('accessorial_' + chargeId, 'accessorial_settle');
    if (alreadyProcessed) return { ok: true, alreadySettled: true };

    if (collected && charge.shipperPaymentRoute === 'direct') {
      await markPaid(load, charge, charge.shipperPaymentIntentId);
      return { ok: true, direct: true };
    }

    // UCC §9-406 (see factoringPaymentRouter.js): if a factoring Notice of
    // Assignment is on file, the carrier's earnings (including accessorials)
    // may NOT be paid to the carrier. FAIL SAFE — if the resolver throws, HOLD.
    let payee;
    try {
      payee = await resolvePayee(load.acceptedBy);
    } catch (e) {
      console.error('[settleAccessorialCharge] resolvePayee failed — holding:', e.message);
      payee = { payTo: 'hold', reason: 'Could not resolve factoring status — held for safety' };
    }

    // Active verified notice: owed to the factor, never paid to the carrier.
    // Charge stays 'approved' (NOT 'paid'); it is owed to the factor and
    // settled out-of-band via AP.
    if (payee.payTo === 'factor') {
      const factorName = payee.assignment?.factorCompanyName || 'factor';
      const remitTo = payee.assignment?.factorRemitTo || 'remit-to on file';
      try {
        await ledgerService.record({
          transactionId: 'accessorial_' + chargeId,
          loadId: load._id,
          entryType: 'factor_remit',
          amountCents: charge.amountCents,
          debitAccount: 'accessorial_payable',
          creditAccount: 'factor_payable',
          description: `Accessorial (${charge.type}) REDIRECTED to factor "${factorName}" (${remitTo}) for Load ${load._id} per NOA (§9-406)`,
          stripeRef: null,
        });
      } catch (e) {
        console.error('[settleAccessorialCharge] ledger factor_remit record failed:', e.message);
      }
      await notifyAdmins({
        type: 'factoring:remit_due',
        title: 'Factor remittance due (accessorial)',
        body: `Load ${load._id}: $${(charge.amountCents / 100).toFixed(2)} accessorial owed to factor "${factorName}" — pay AP, NOT carrier.`,
        link: '/dashboard/admin',
        metadata: { loadId: String(load._id), chargeId: String(chargeId), amountCents: charge.amountCents, factorCompanyName: factorName },
      });
      return { ok: true, redirectedToFactor: true };
    }

    // Hold: a pending notice, competing claims, or the factoring check failed.
    if (payee.payTo === 'hold') {
      try {
        await ledgerService.record({
          transactionId: 'accessorial_' + chargeId,
          loadId: load._id,
          entryType: 'payout_held',
          amountCents: charge.amountCents,
          debitAccount: 'accessorial_payable',
          creditAccount: 'payout_held',
          description: `Accessorial (${charge.type}) HELD for Load ${load._id}: ${payee.reason || 'factoring NOA unresolved'} (§9-406)`,
          stripeRef: null,
        });
      } catch (e) {
        console.error('[settleAccessorialCharge] ledger payout_held record failed:', e.message);
      }
      await notifyAdmins({
        type: 'factoring:payout_held',
        title: 'Accessorial payout held — NOA review',
        body: `Load ${load._id}: $${(charge.amountCents / 100).toFixed(2)} accessorial withheld. ${payee.reason || 'Factoring NOA unresolved.'}`,
        link: '/dashboard/admin',
        metadata: { loadId: String(load._id), chargeId: String(chargeId), amountCents: charge.amountCents, reason: payee.reason },
      });
      return { ok: true, held: true, reason: payee.reason };
    }

    // No notice: pay the carrier from the money the platform collected.
    let transferId;
    if (stripe) {
      const carrier = await User.findById(load.acceptedBy).select('stripe');
      if (!carrier?.stripe?.connectAccountId) {
        // Nothing sent, so the charge is NOT paid. Release the once-only claim so it can be settled when the
        // carrier finishes payout setup.
        try { await ledgerService.unmarkProcessed('accessorial_' + chargeId); } catch (_) { /* retried later */ }
        return { ok: false, error: 'The carrier has no payout account yet, so nothing was sent.' };
      }
      const transfer = await stripe.transfers.create({
        amount: charge.amountCents,
        currency: 'usd',
        destination: carrier.stripe.connectAccountId,
        transfer_group: `load_${load._id}`,
        metadata: { loadId: String(load._id), accessorialType: charge.type },
      }, { idempotencyKey: `accessorial_payout_${chargeId}` });
      transferId = transfer.id;
    }
    await markPaid(load, charge, transferId);
    return { ok: true, transferId };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

module.exports = { collectAccessorialFromShipper, recordCollection, settleAccessorialCharge, paidOffline };
