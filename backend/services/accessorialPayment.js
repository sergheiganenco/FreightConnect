/**
 * Extra charges on a load (detention, lumper, cancelled-truck fee): collecting an approved charge from
 * the shipper's saved card, and paying it to the carrier (or owing it to the factor under a notice).
 */
const getStripe = require('./stripeClient');
const ledgerService = require('./ledgerService');
const billing = require('./detentionBillingService');
const { resolvePayee } = require('./factoringPaymentRouter');
const { notifyAdmins } = require('../utils/notifyUser');
const Load = require('../models/Load');
const User = require('../models/User');

/**
 * Path B — collect an approved accessorial (e.g. detention) from the shipper
 * OFF-SESSION (Merchant-Initiated Transaction) against their saved card.
 *
 * Does NOT mutate the charge — pure orchestration; the caller persists the
 * returned status. Stripe is injectable for testing.
 *
 * Preconditions (else a non-ok code the caller can fall back on):
 *   - Stripe configured           → else { code: 'stripe_unavailable' }
 *   - shipper customer + saved PM  → else { code: 'no_payment_method' }
 *   - shipper accepted the mandate → else { code: 'no_mandate' }
 *
 * @returns {Promise<{ ok, requiresAction?, status?, clientSecret?, paymentIntentId?, code?, error?, declineCode? }>}
 */
async function collectAccessorialFromShipper(loadId, chargeId, stripeClient) {
  const stripe = stripeClient || getStripe();
  if (!stripe) return { ok: false, code: 'stripe_unavailable' };

  const load = await Load.findById(loadId).select('postedBy accessorialCharges');
  if (!load) return { ok: false, code: 'not_found', error: 'Load not found' };
  const charge = load.accessorialCharges.id(chargeId);
  if (!charge) return { ok: false, code: 'not_found', error: 'Charge not found' };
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
    }, { idempotencyKey: `accessorial_collect_${chargeId}` });

    if (intent.status === 'succeeded') {
      return { ok: true, status: 'collected', paymentIntentId: intent.id };
    }
    if (intent.status === 'requires_action') {
      return { ok: false, requiresAction: true, status: 'requires_action', clientSecret: intent.client_secret, paymentIntentId: intent.id };
    }
    return { ok: false, code: 'unexpected_status', status: 'failed', error: `Unexpected payment status: ${intent.status}`, paymentIntentId: intent.id };
  } catch (err) {
    // Off-session SCA surfaces as a thrown error with the PI attached.
    if (err && err.code === 'authentication_required' && err.raw && err.raw.payment_intent) {
      const pi = err.raw.payment_intent;
      return { ok: false, requiresAction: true, status: 'requires_action', clientSecret: pi.client_secret, paymentIntentId: pi.id };
    }
    return { ok: false, code: 'card_error', status: 'failed', error: err.message, declineCode: err.decline_code };
  }
}

/**
 * Settle (pay out) an approved accessorial charge to the carrier.
 * For simplicity, creates a Stripe transfer to the carrier's connect account.
 * Returns { ok, transferId, error }.
 */
async function settleAccessorialCharge(loadId, chargeId) {
  try {
    const load = await Load.findById(loadId);
    if (!load) return { ok: false, error: 'Load not found' };
    const charge = load.accessorialCharges.id(chargeId);
    if (!charge) return { ok: false, error: 'Charge not found' };
    if (charge.status !== 'approved') return { ok: false, error: 'Charge not approved' };
    // Enforced here, not in callers: unverified / legacy (null) detention is held until an admin confirms it,
    // and a charge whose dwell event was cancelled or belongs to an earlier booking is never paid.
    if (!billing.isAutoPayable(charge)) return { ok: false, held: true, error: 'Charge is awaiting manual review: location not verified' };
    if (!(await billing.chargeEventBillable(load, charge))) return { ok: false, error: 'Dwell event is cancelled or belongs to an earlier booking' };

    // Idempotency: guard against double-paying the same accessorial charge.
    // If already processed, return without transferring again.
    const alreadyProcessed = await ledgerService.markProcessedOnce('accessorial_' + chargeId, 'accessorial_settle');
    if (alreadyProcessed) return { ok: true, alreadySettled: true };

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

    // ── Path B: active verified NOA → owe the factor, do NOT pay carrier ──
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
      charge.note = `Redirected to factor "${factorName}" per NOA (§9-406) — pay out-of-band, not carrier.`;
      await load.save();
      await notifyAdmins({
        type: 'factoring:remit_due',
        title: 'Factor remittance due (accessorial)',
        body: `Load ${load._id}: $${(charge.amountCents / 100).toFixed(2)} accessorial owed to factor "${factorName}" — pay AP, NOT carrier.`,
        link: '/dashboard/admin',
        metadata: { loadId: String(load._id), chargeId: String(chargeId), amountCents: charge.amountCents, factorCompanyName: factorName },
      });
      return { ok: true, redirectedToFactor: true };
    }

    // ── Path C: hold (pending NOA, competing claims, or resolver failure) ──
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

    // ── Path A: no NOA → normal carrier settlement (prior behavior) ──
    let transferId;
    const stripe = getStripe();
    if (stripe) {
      const carrier = await User.findById(load.acceptedBy).select('stripe');
      if (carrier?.stripe?.connectAccountId) {
        const transfer = await stripe.transfers.create({
          amount: charge.amountCents,
          currency: 'usd',
          destination: carrier.stripe.connectAccountId,
          transfer_group: `load_${load._id}`,
          metadata: { loadId: String(load._id), accessorialType: charge.type },
        });
        transferId = transfer.id;
      }
      // Payments are on but nothing was sent (the carrier has no payout account yet): the charge is NOT paid.
      // Release the once-only claim so it can be settled when the carrier finishes payout setup.
      if (!transferId) {
        try { await ledgerService.unmarkProcessed('accessorial_' + chargeId); } catch (_) { /* retried later */ }
        return { ok: false, error: 'The carrier has no payout account yet, so nothing was sent.' };
      }
    }
    charge.status = 'paid';
    charge.paidAt = new Date();
    await load.save();

    // Ledger: accessorial payable is settled to the carrier. Never let a ledger
    // failure undo the actual transfer/state change above.
    try {
      await ledgerService.record({
        transactionId: 'accessorial_' + chargeId,
        loadId: load._id,
        entryType: 'accessorial_settle',
        amountCents: charge.amountCents,
        debitAccount: 'accessorial_payable',
        creditAccount: 'carrier_payable',
        description: `Accessorial (${charge.type}) settled for Load ${load._id}`,
        stripeRef: transferId || null,
      });
    } catch (e) {
      console.error('[settleAccessorialCharge] ledger record failed:', e.message);
    }

    return { ok: true, transferId };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

module.exports = { collectAccessorialFromShipper, settleAccessorialCharge };
