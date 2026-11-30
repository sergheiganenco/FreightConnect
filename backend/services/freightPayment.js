/**
 * The freight payment for one load.
 *
 *   booking    createHold       authorise the shipper's card; nothing is charged
 *   waiting    renewHold        replace a hold before the card network lets it expire
 *   delivery   startHoldWindow  start the window in which a dispute can still stop the charge
 *   window end settle           charge the card and pay the carrier
 *   dispute    settleDispute    charge only the carrier's share; the rest of the authorisation is released
 *
 * Until the charge, the money stays on the shipper's card. Where it goes is fixed when the hold is
 * made, because Stripe cannot redirect a charge afterwards:
 *
 *   direct    the charge is made for the carrier's own Stripe account. Stripe pays the carrier and
 *             hands the platform only its fee; the platform never holds the freight money.
 *   platform  the platform collects, because the carrier may not be paid directly: a factoring notice
 *             is on file (UCC 9-406: the debt belongs to the factor) or the carrier has no payout
 *             account yet. The payout is then sent, owed to the factor, or held.
 *
 * All amounts are integer cents. Nothing here marks money as moved unless Stripe confirmed it.
 */
const getStripe = require('./stripeClient');
const ledgerService = require('./ledgerService');
const { calculatePlatformFee } = require('./paymentValidator');
const { resolvePayee } = require('./factoringPaymentRouter');
const { notifyUserSafe, notifyAdmins } = require('../utils/notifyUser');
const { getIO } = require('../utils/socket');
const Load = require('../models/Load');
const User = require('../models/User');
const Payment = require('../models/Payment');
const Invoice = require('../models/Invoice');

// After delivery the shipper has this long to file a dispute before the card is charged. The screens say "48 hours" too.
const HOLD_HOURS = 48;
// Card networks drop an authorisation after 5 days (Visa) to 7 days (others). A hold older than this is replaced.
const HOLD_RENEW_DAYS = 4;
const RENEWABLE_STATUSES = ['accepted', 'in-transit', 'delivered', 'disputed'];
const dollars = (cents) => `$${(cents / 100).toFixed(2)}`;

// Who may receive the carrier's money right now. Any doubt means "hold": paying a carrier whose
// invoices belong to a factor can make the shipper pay twice.
async function payeeFor(carrierId) {
  try {
    return await resolvePayee(carrierId);
  } catch (e) {
    console.error('[freightPayment] could not check factoring status, holding:', e.message);
    return { payTo: 'hold', reason: 'Could not check factoring status' };
  }
}

async function payoutAccountOf(carrierId) {
  const carrier = await User.findById(carrierId).select('stripe');
  return (carrier && carrier.stripe && carrier.stripe.connectAccountId) || null;
}

async function shipperHasPaymentMethod(shipperId) {
  const shipper = await User.findById(shipperId).select('stripe').catch(() => null);
  return Boolean(shipper && shipper.stripe && shipper.stripe.customerId);
}

async function customerFor(stripe, shipperId) {
  const shipper = await User.findById(shipperId).select('stripe email name');
  if (shipper && shipper.stripe && shipper.stripe.customerId) return shipper.stripe.customerId;
  const customer = await stripe.customers.create({
    email: shipper && shipper.email,
    name: shipper && shipper.name,
    metadata: { userId: String(shipperId) },
  });
  await User.findByIdAndUpdate(shipperId, { 'stripe.customerId': customer.id });
  return customer.id;
}

/**
 * Create the card hold for a booked load, or reuse the one this booking already has.
 * The shipper confirms it in the browser with the returned clientSecret; the webhook then marks it held.
 * @returns {Promise<{ funded: boolean, paymentIntentId?: string, clientSecret?: string, error?: string }>}
 */
async function createHold(loadId) {
  try {
    const stripe = getStripe();
    if (!stripe) return { funded: false, error: 'Stripe not configured' };
    const load = await Load.findById(loadId);
    if (!load) return { funded: false, error: 'Load not found' };
    const amountCents = load.rateCents != null ? load.rateCents : Math.round(load.rate * 100);

    const existing = await Payment.findOne({ loadId: load._id, status: { $in: ['pending', 'in_escrow'] } }).select('+stripeClientSecret');
    if (existing) {
      // Reuse a hold only if it is for THIS booking. A leftover from an earlier booking would charge
      // the old amount and pay the old carrier.
      const sameBooking = String(existing.carrierId || '') === String(load.acceptedBy || '') && existing.amountCents === amountCents;
      if (sameBooking) {
        if (load.escrowPaymentIntentId !== existing.stripePaymentIntentId) {
          await Load.updateOne({ _id: load._id }, { $set: { escrowPaymentIntentId: existing.stripePaymentIntentId } });
        }
        return { funded: existing.status === 'in_escrow', paymentIntentId: existing.stripePaymentIntentId, clientSecret: existing.stripeClientSecret };
      }
      if (existing.stripePaymentIntentId) {
        try { await stripe.paymentIntents.cancel(existing.stripePaymentIntentId, { cancellation_reason: 'abandoned' }); }
        catch (e) { return { funded: false, error: 'An earlier payment hold for this load could not be cancelled. Contact support.' }; }
      }
      existing.status = 'cancelled';
      await existing.save();
    }

    const feeCents = calculatePlatformFee(amountCents);
    const payee = await payeeFor(load.acceptedBy);
    const destination = payee.payTo === 'carrier' ? await payoutAccountOf(load.acceptedBy) : null;
    const base = {
      amount: amountCents,
      currency: 'usd',
      capture_method: 'manual',
      customer: await customerFor(stripe, load.postedBy),
      setup_future_usage: 'off_session', // the saved card is what later extra charges (detention) are collected from
      metadata: { loadId: String(load._id), shipperId: String(load.postedBy), carrierId: String(load.acceptedBy || ''), type: 'freight_escrow' },
    };
    // One hold per booking even on a double click. The count of earlier payments is in the key so a
    // re-booking after a cancelled hold gets a fresh one, not Stripe's remembered, cancelled one.
    const key = `escrow_hold_${load._id}_${load.acceptedBy || 'none'}_${amountCents}_${await Payment.countDocuments({ loadId: load._id })}`;

    let route = destination ? 'direct' : 'platform';
    let intent;
    if (route === 'direct') {
      try {
        intent = await stripe.paymentIntents.create(
          { ...base, transfer_data: { destination }, application_fee_amount: feeCents },
          { idempotencyKey: `${key}_direct` },
        );
      } catch (e) {
        // The carrier's Stripe account cannot take charges yet (setup unfinished or restricted).
        console.warn(`[freightPayment] direct hold refused for load ${load._id}, collecting on the platform instead:`, e.message);
        route = 'platform';
      }
    }
    if (!intent) intent = await stripe.paymentIntents.create(base, { idempotencyKey: key });

    await Payment.create({
      loadId: load._id,
      shipperId: load.postedBy,
      carrierId: load.acceptedBy,
      ...amounts(amountCents),
      status: 'pending',
      route,
      stripePaymentIntentId: intent.id,
      stripeClientSecret: intent.client_secret,
    });
    await Load.findByIdAndUpdate(load._id, { escrowPaymentIntentId: intent.id });
    return { funded: false, paymentIntentId: intent.id, clientSecret: intent.client_secret };
  } catch (err) {
    return { funded: false, error: err.message };
  }
}

// The money fields of a payment for a given charged amount (cents are the truth; dollars are shown).
function amounts(amountCents) {
  const feeCents = calculatePlatformFee(amountCents);
  const payoutCents = amountCents - feeCents;
  return {
    amountCents, platformFeeCents: feeCents, carrierPayoutCents: payoutCents,
    amount: amountCents / 100, platformFee: feeCents / 100, carrierPayout: payoutCents / 100,
  };
}

/** Release the authorisation on the shipper's card (the load was cancelled or re-posted). Throws if Stripe refuses. */
async function cancelHold(paymentIntentId) {
  if (!paymentIntentId) throw new Error('paymentIntentId is required');
  const stripe = getStripe();
  if (!stripe) throw new Error('STRIPE_SECRET_KEY is not configured');
  const cancelled = await stripe.paymentIntents.cancel(paymentIntentId, { cancellation_reason: 'requested_by_customer' });
  return { success: true, status: cancelled.status };
}

/**
 * Replace a hold that is close to expiring with a fresh one on the same saved card, without the
 * shipper present. The new hold is made first and the old one released after, so the load is never
 * left without a hold. If the card refuses, the old hold stays and people are told once.
 * @returns {Promise<{ ok: boolean, code?: string, error?: string, paymentIntentId?: string }>}
 */
async function renewHold(paymentId, stripeClient) {
  const stripe = stripeClient || getStripe();
  if (!stripe) return { ok: false, code: 'stripe_unavailable' };
  const payment = await Payment.findById(paymentId);
  if (!payment || payment.status !== 'in_escrow' || !payment.stripePaymentIntentId) return { ok: false, code: 'not_held' };
  const oldId = payment.stripePaymentIntentId;
  // Only a booking that is still live and still uses this hold. A cancelled, re-posted or decided
  // load must never put a new authorisation on the shipper's card.
  const load = await Load.findById(payment.loadId).select('status acceptedBy escrowPaymentIntentId');
  const live = load && RENEWABLE_STATUSES.includes(load.status)
    && String(load.acceptedBy) === String(payment.carrierId) && load.escrowPaymentIntentId === oldId;
  if (!live) return { ok: false, code: 'not_held' };

  let fresh;
  try {
    const old = await stripe.paymentIntents.retrieve(oldId);
    const params = {
      amount: payment.amountCents,
      currency: 'usd',
      capture_method: 'manual',
      customer: old.customer,
      payment_method: old.payment_method,
      off_session: true,
      confirm: true,
      metadata: old.metadata,
    };
    if (payment.route === 'direct') {
      params.transfer_data = { destination: old.transfer_data.destination };
      params.application_fee_amount = payment.platformFeeCents;
    }
    fresh = await stripe.paymentIntents.create(params, { idempotencyKey: `hold_renew_${oldId}` });
    if (fresh.status !== 'requires_capture') throw new Error(`the new hold is "${fresh.status}", not authorised`);
  } catch (e) {
    if (fresh) await stripe.paymentIntents.cancel(fresh.id).catch(() => {});
    return holdRenewalFailed(payment, e.message);
  }

  // Swap only if the old hold is still the live one; a charge or cancellation in the meantime wins.
  const swapped = await Payment.findOneAndUpdate(
    { _id: payment._id, status: 'in_escrow', stripePaymentIntentId: oldId },
    { $set: { stripePaymentIntentId: fresh.id, stripeChargeId: fresh.latest_charge || null, holdRenewedAt: new Date(), holdRenewFailedAt: null }, $unset: { stripeClientSecret: 1 } },
  );
  if (!swapped) {
    await stripe.paymentIntents.cancel(fresh.id).catch(() => {});
    return { ok: false, code: 'not_held' };
  }
  await Load.updateOne({ _id: payment.loadId, escrowPaymentIntentId: oldId }, { $set: { escrowPaymentIntentId: fresh.id } });
  // The payment no longer points at the old hold, so its "cancelled" webhook changes nothing.
  try {
    await stripe.paymentIntents.cancel(oldId);
  } catch (e) {
    // Stripe refuses to cancel a hold that was charged while this ran. The charge stands on the old
    // hold, so the new one must go and the records point back at the old one.
    console.warn(`[freightPayment] old hold ${oldId} could not be released, keeping it:`, e.message);
    // Records first: they must never point at a hold that is about to be cancelled.
    await Payment.updateOne({ _id: payment._id, stripePaymentIntentId: fresh.id }, { $set: { stripePaymentIntentId: oldId, stripeChargeId: payment.stripeChargeId || null } });
    await Load.updateOne({ _id: payment.loadId, escrowPaymentIntentId: fresh.id }, { $set: { escrowPaymentIntentId: oldId } });
    await stripe.paymentIntents.cancel(fresh.id).catch((err) => console.error(`[freightPayment] stray hold ${fresh.id} needs cancelling in Stripe:`, err.message));
    return { ok: false, code: 'not_held' };
  }
  return { ok: true, paymentIntentId: fresh.id };
}

// The card refused a new hold. Tell the shipper and the admins once; the job does not try this payment again.
async function holdRenewalFailed(payment, error) {
  console.warn(`[freightPayment] renewing the hold for load ${payment.loadId} failed:`, error);
  await Payment.updateOne({ _id: payment._id }, { $set: { holdRenewFailedAt: new Date() } });
  await notifyUserSafe(String(payment.shipperId), {
    type: 'payment:hold_renew_failed',
    title: 'Your card hold could not be renewed',
    body: `The ${dollars(payment.amountCents)} hold for your load is about to expire and your card refused a new one. FreightConnect staff will contact you to arrange payment.`,
    link: '/dashboard/shipper/loads',
    metadata: { loadId: String(payment.loadId) },
  });
  await notifyAdmins({
    type: 'payment:hold_renew_failed',
    title: 'A card hold is about to expire',
    body: `Load ${payment.loadId}: the ${dollars(payment.amountCents)} hold could not be renewed (${error}). Arrange payment with the shipper before the hold lapses.`,
    link: '/dashboard/admin/ops-desk',
    metadata: { loadId: String(payment.loadId), paymentId: String(payment._id), priority: 'high' },
  });
  return { ok: false, code: 'renew_failed', error };
}

/**
 * Delivery: start the hold window. Nothing is charged yet; the settlement job charges when it ends.
 * Never throws: a delivery must not fail because of money.
 * @returns {Promise<{ started: boolean, captureAfter?: Date, reason?: string }>}
 */
async function startHoldWindow(loadId) {
  try {
    const captureAfter = new Date(Date.now() + HOLD_HOURS * 3600 * 1000);
    const payment = await Payment.findOneAndUpdate(
      { loadId, status: 'in_escrow', captureAfter: null },
      { $set: { captureAfter } },
      { new: true },
    );
    if (!payment) return { started: false, reason: 'no_hold' };
    const when = `${HOLD_HOURS} hours`;
    notifyUserSafe(String(payment.shipperId), {
      type: 'payment:hold_window',
      title: 'Delivered: your card is charged in ' + when,
      body: `${dollars(payment.amountCents)} will be charged in ${when}. If something is wrong with the delivery, file a dispute before then and the charge waits for the decision.`,
      link: '/dashboard/shipper/loads',
      metadata: { loadId: String(loadId), captureAfter },
    });
    notifyUserSafe(String(payment.carrierId), {
      type: 'payment:hold_window',
      title: 'Delivered: payment is sent in ' + when,
      body: `${dollars(payment.carrierPayoutCents)} is paid ${when} after delivery unless the shipper files a dispute.`,
      link: '/dashboard/carrier/payments',
      metadata: { loadId: String(loadId), captureAfter },
    });
    return { started: true, captureAfter };
  } catch (err) {
    console.error('[freightPayment] startHoldWindow failed (non-fatal):', err.message);
    return { started: false, reason: 'error' };
  }
}

/**
 * Charge `amountCents` of the hold and send the carrier's share where it may go.
 * The one place a freight charge is made; settle and settleDispute both end here.
 * @returns {Promise<{ ok: boolean, code?: string, error?: string, status?: string }>}
 */
async function chargeAndRoute(stripe, payment, amountCents) {
  const payee = await payeeFor(payment.carrierId);
  const direct = payment.route === 'direct';
  const paidDirect = direct && payee.payTo === 'carrier';
  const money = amounts(amountCents);

  // The platform collects and must pass the money on itself: check it can before taking it,
  // so the shipper is never charged for a payout that has nowhere to go.
  if (!direct && payee.payTo === 'carrier' && !(await payoutAccountOf(payment.carrierId))) {
    return { ok: false, code: 'no_payout_account' };
  }

  const params = { amount_to_capture: amountCents, expand: ['latest_charge'] };
  // A direct charge sends everything except the fee to the carrier. If a factoring notice arrived
  // after booking, the "fee" is the whole amount: all of it stays with the platform to pass to the factor.
  if (direct) params.application_fee_amount = paidDirect ? money.platformFeeCents : amountCents;

  let captured;
  try {
    captured = await stripe.paymentIntents.capture(payment.stripePaymentIntentId, params, { idempotencyKey: `capture_${payment._id}_${amountCents}` });
  } catch (e) {
    console.error(`[freightPayment] charging the hold for load ${payment.loadId} failed:`, e.message);
    return { ok: false, code: 'capture_failed', error: e.message, permanent: e.type === 'StripeInvalidRequestError' };
  }
  const charge = captured.latest_charge;
  const chargeId = (charge && charge.id) || charge || payment.stripeChargeId;

  Object.assign(payment, money, { stripeChargeId: chargeId });
  if (paidDirect) {
    payment.status = 'released';
    payment.payoutRoute = 'carrier';
    payment.stripeTransferId = (charge && charge.transfer && (charge.transfer.id || charge.transfer)) || undefined;
    payment.releasedAt = new Date();
  } else {
    payment.status = 'captured';
    payment.payoutRoute = payee.payTo === 'carrier' ? 'carrier' : payee.payTo === 'factor' ? 'factor' : 'held';
  }
  await payment.save();
  await issueInvoice(payment);

  if (paidDirect) {
    await recordPayout(payment, chargeId);
    notifyCarrierPaid(payment);
  } else if (payee.payTo === 'carrier') {
    const payout = await payoutCaptured(payment._id, stripe);
    if (!payout.ok) {
      await notifyAdmins({
        type: 'payment:payout_failed',
        title: 'Carrier payout failed after the shipper was charged',
        body: `Load ${payment.loadId}: ${dollars(money.carrierPayoutCents)} was not sent to the carrier (${payout.error || payout.code}). Retry it from the operations desk.`,
        link: '/dashboard/admin/ops-desk',
        metadata: { loadId: String(payment.loadId), payoutCents: money.carrierPayoutCents },
      });
    }
  } else {
    await recordOwedElsewhere(payment, payee);
  }

  const io = getIO();
  if (io) io.to(`user_${payment.shipperId}`).emit('payment:released', { loadId: payment.loadId, amount: payment.amount });
  const final = await Payment.findById(payment._id).select('status');
  return { ok: true, status: final.status };
}

// The shipper was charged, so the invoice is real. One per load.
async function issueInvoice(payment) {
  if (await Invoice.findOne({ loadId: payment.loadId })) return;
  const load = await Load.findById(payment.loadId).select('title origin destination');
  await Invoice.create({
    loadId: payment.loadId,
    shipperId: payment.shipperId,
    carrierId: payment.carrierId,
    subtotalCents: payment.amountCents,
    platformFeeCents: payment.platformFeeCents,
    totalCents: payment.amountCents,
    subtotal: payment.amount,
    platformFee: payment.platformFee,
    total: payment.amount,
    status: 'paid',
    paidAt: new Date(),
    issuedAt: new Date(),
    stripePaymentIntentId: payment.stripePaymentIntentId,
    lineItems: [{
      description: `Freight: ${load ? `${load.title} (${load.origin} → ${load.destination})` : payment.loadId}`,
      quantity: 1,
      unitAmount: payment.amount,
      total: payment.amount,
    }],
  });
}

// Ledger for money that reached the carrier. A ledger failure never undoes a real payout.
async function recordPayout(payment, stripeRef) {
  try {
    const entry = { transactionId: `carrier_payout_${stripeRef}`, loadId: String(payment.loadId), creditAccount: 'escrow_holding', stripeRef };
    await ledgerService.record({
      ...entry, entryType: 'carrier_payout', amountCents: payment.carrierPayoutCents, debitAccount: 'carrier_payable',
      description: `Carrier payout for Load ${payment.loadId}`,
    });
    if (payment.platformFeeCents > 0) {
      await ledgerService.record({
        ...entry, entryType: 'platform_fee', amountCents: payment.platformFeeCents, debitAccount: 'platform_revenue',
        description: `Platform fee for Load ${payment.loadId}`,
      });
    }
  } catch (e) {
    console.error('[freightPayment] ledger payout record failed:', e.message);
  }
}

function notifyCarrierPaid(payment) {
  notifyUserSafe(String(payment.carrierId), {
    type: 'payment:released',
    title: 'Payout released',
    body: `${dollars(payment.carrierPayoutCents)} was sent to your payout account.`,
    link: '/dashboard/carrier/payments',
    metadata: { loadId: payment.loadId },
  });
  const io = getIO();
  if (io) io.to(`user_${payment.carrierId}`).emit('payment:released', { loadId: payment.loadId, amount: payment.carrierPayout });
}

// Collected by the platform and not payable to the carrier: owed to a factor, or held until the notice is sorted out.
async function recordOwedElsewhere(payment, payee) {
  const toFactor = payee.payTo === 'factor';
  const factorName = (payee.assignment && payee.assignment.factorCompanyName) || 'factor';
  const remitTo = (payee.assignment && payee.assignment.factorRemitTo) || 'remit-to on file';
  const reason = payee.reason || 'Factoring notice unresolved';
  try {
    await ledgerService.record({
      transactionId: `${toFactor ? 'factor_remit' : 'payout_held'}_${payment.loadId}_${payment.stripeChargeId}`,
      loadId: String(payment.loadId),
      entryType: toFactor ? 'factor_remit' : 'payout_held',
      amountCents: payment.carrierPayoutCents,
      debitAccount: 'carrier_payable',
      creditAccount: toFactor ? 'factor_payable' : 'payout_held',
      description: toFactor
        ? `Carrier payout for Load ${payment.loadId} is owed to factor "${factorName}" (${remitTo}) under its notice of assignment`
        : `Carrier payout held for Load ${payment.loadId}: ${reason}`,
      stripeRef: null,
    });
  } catch (e) {
    console.error('[freightPayment] ledger record failed:', e.message);
  }
  await notifyAdmins({
    type: toFactor ? 'factoring:remit_due' : 'factoring:payout_held',
    title: toFactor ? 'Factor remittance due' : 'Carrier payout held: factoring notice review',
    body: toFactor
      ? `Load ${payment.loadId}: ${dollars(payment.carrierPayoutCents)} is owed to factor "${factorName}". Pay the factor, not the carrier.`
      : `Load ${payment.loadId}: ${dollars(payment.carrierPayoutCents)} withheld. ${reason}`,
    link: '/dashboard/admin/ops-desk',
    metadata: { loadId: String(payment.loadId), payoutCents: payment.carrierPayoutCents, reason: payee.reason, assignmentId: payee.assignment && payee.assignment._id },
  });
}

/**
 * Charge the hold in full once the window after delivery has passed. Run by jobs/paymentSettlementMonitor.
 * A disputed load is not settled here: the dispute decision does it (settleDispute).
 * @returns {Promise<{ ok: boolean, code?: string, error?: string, status?: string }>}
 */
async function settle(paymentId) {
  const stripe = getStripe();
  if (!stripe) return { ok: false, code: 'stripe_unavailable' };
  const payment = await Payment.findById(paymentId);
  if (!payment || payment.status !== 'in_escrow' || !payment.stripePaymentIntentId) return { ok: false, code: 'not_payable' };
  const load = await Load.findById(payment.loadId).select('status');
  if (!load || load.status !== 'delivered') return { ok: false, code: 'not_delivered' };

  const result = await chargeAndRoute(stripe, payment, payment.amountCents);
  if (result.code === 'capture_failed' && result.permanent) {
    // The authorisation is gone (expired or cancelled at the bank). Retrying cannot work; a person has to collect.
    await Payment.updateOne({ _id: payment._id, status: 'in_escrow' }, { $set: { status: 'failed', failedAt: new Date() } });
    await notifyAdmins({
      type: 'payment:capture_failed',
      title: 'A delivered load could not be charged',
      body: `Load ${payment.loadId}: the card hold for ${dollars(payment.amountCents)} could not be charged (${result.error}). Collect from the shipper another way.`,
      link: '/dashboard/admin/ops-desk',
      metadata: { loadId: String(payment.loadId), paymentId: String(payment._id), priority: 'high' },
    });
  }
  return result;
}

/**
 * A resolved dispute: charge only the carrier's share of the hold. The shipper's share is never
 * charged; Stripe releases the rest of the authorisation.
 * Does nothing (and says why) when payments are off or the load has no card hold.
 * @returns {Promise<{ ok: boolean, code?: string, error?: string, carrierShareCents?: number, releasedCents?: number, status?: string }>}
 */
async function settleDispute(loadId, carrierPayoutPercent, stripeClient) {
  const stripe = stripeClient || getStripe();
  if (!stripe) return { ok: false, code: 'stripe_unavailable' };
  const load = await Load.findById(loadId).select('escrowPaymentIntentId');
  if (!load || !load.escrowPaymentIntentId) return { ok: false, code: 'no_escrow' };
  const payment = await Payment.findOne({ loadId, stripePaymentIntentId: load.escrowPaymentIntentId });
  if (!payment) return { ok: false, code: 'no_escrow' };

  if (payment.status !== 'in_escrow') {
    // The money already moved: a split now needs a refund or a reversal that a person must decide.
    if (['captured', 'released'].includes(payment.status)) {
      await notifyAdmins({
        type: 'payment:dispute_after_payout',
        title: 'Dispute resolved after the money already moved',
        body: `Load ${loadId}: the payment is already "${payment.status}", so the ${carrierPayoutPercent}% carrier share was not applied automatically. Adjust it in Stripe.`,
        link: '/dashboard/admin/ops-desk',
        metadata: { loadId, paymentId: payment._id, carrierPayoutPercent },
      });
    }
    return { ok: false, code: 'not_in_escrow' };
  }

  const pct = Math.max(0, Math.min(100, Number(carrierPayoutPercent)));
  const carrierShareCents = Math.round((payment.amountCents * pct) / 100);
  const releasedCents = payment.amountCents - carrierShareCents;

  if (carrierShareCents === 0) {
    try { await stripe.paymentIntents.cancel(payment.stripePaymentIntentId, { cancellation_reason: 'requested_by_customer' }); }
    catch (e) { return { ok: false, code: 'stripe_error', error: e.message }; }
    payment.status = 'cancelled';
    payment.refundedAt = new Date();
    await payment.save();
    return { ok: true, carrierShareCents, releasedCents, status: payment.status };
  }

  const result = await chargeAndRoute(stripe, payment, carrierShareCents);
  if (!result.ok) return { ok: false, code: result.code === 'capture_failed' ? 'stripe_error' : result.code, error: result.error };
  try {
    await ledgerService.record({
      transactionId: `dispute_${loadId}`,
      loadId,
      entryType: 'dispute_settlement',
      amountCents: carrierShareCents,
      debitAccount: 'escrow_holding',
      creditAccount: 'carrier_payable',
      description: `Dispute resolved: carrier ${pct}% (${dollars(carrierShareCents)}); ${dollars(releasedCents)} never charged to the shipper`,
      stripeRef: payment.stripePaymentIntentId,
    });
  } catch (e) { console.error('[freightPayment] dispute ledger failed:', e.message); }
  return { ok: true, carrierShareCents, releasedCents, status: result.status };
}

/**
 * Send the carrier payout for a payment the platform collected but has not passed on (the transfer
 * failed, or it was just charged). Safe to call twice: Stripe sees the same idempotency key and the
 * record moves captured -> released once. Never pays the carrier while a factoring notice stands.
 * @returns {Promise<{ ok: boolean, code?: string, error?: string, transferId?: string, payoutCents?: number }>}
 */
async function payoutCaptured(paymentId, stripeClient) {
  const stripe = stripeClient || getStripe();
  if (!stripe) return { ok: false, code: 'stripe_unavailable' };
  const payment = await Payment.findById(paymentId);
  if (!payment) return { ok: false, code: 'not_found' };
  if (payment.status !== 'captured' || payment.stripeTransferId) return { ok: false, code: 'not_payable' };
  if (!payment.stripeChargeId) return { ok: false, code: 'no_charge' };
  if (!(payment.carrierPayoutCents > 0)) return { ok: false, code: 'nothing_to_pay' };
  // Once assigned to a factoring company the debt is the factor's for good, even if the notice is
  // withdrawn later. Paying the carrier now would pay the same load twice.
  if (payment.payoutRoute === 'factor') return { ok: false, code: 'held_for_factoring', error: 'This payout was assigned to the factoring company' };

  const payee = await payeeFor(payment.carrierId);
  if (payee.payTo !== 'carrier') {
    if (payee.payTo === 'factor') await Payment.updateOne({ _id: payment._id }, { $set: { payoutRoute: 'factor' } });
    return { ok: false, code: 'held_for_factoring', error: payee.reason || 'A factoring notice is on file for this carrier' };
  }
  const destination = await payoutAccountOf(payment.carrierId);
  if (!destination) return { ok: false, code: 'no_payout_account' };

  let transfer;
  try {
    transfer = await stripe.transfers.create({
      amount: payment.carrierPayoutCents,
      currency: 'usd',
      destination,
      source_transaction: payment.stripeChargeId,
      metadata: { loadId: String(payment.loadId), paymentIntentId: payment.stripePaymentIntentId, type: 'carrier_payout' },
    }, { idempotencyKey: `payout_${payment._id}` });
  } catch (e) {
    return { ok: false, code: 'stripe_error', error: e.message };
  }
  await Payment.updateOne(
    { _id: payment._id, status: 'captured' },
    { $set: { status: 'released', stripeTransferId: transfer.id, releasedAt: new Date() } },
  );
  await recordPayout(payment, transfer.id);
  notifyCarrierPaid(payment);
  return { ok: true, transferId: transfer.id, payoutCents: payment.carrierPayoutCents };
}

module.exports = {
  HOLD_HOURS,
  HOLD_RENEW_DAYS,
  shipperHasPaymentMethod,
  createHold,
  cancelHold,
  renewHold,
  startHoldWindow,
  settle,
  settleDispute,
  payoutCaptured,
};
