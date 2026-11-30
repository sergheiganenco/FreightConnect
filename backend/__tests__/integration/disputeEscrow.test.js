/**
 * freightPayment.settleDispute: what happens to the card hold when a dispute is resolved.
 * Only the carrier's share is charged; the shipper's share is never taken. Does nothing without
 * Stripe or without a hold. Stripe is injected so the calls can be inspected.
 */
require('../setup');
const { createTestUser, createTestLoad } = require('../helpers');
const Payment = require('../../models/Payment');
const User = require('../../models/User');
const freightPayment = require('../../services/freightPayment');

function fakeStripe() {
  const calls = { captures: [], cancels: [], refunds: [], transfers: [] };
  return {
    calls,
    paymentIntents: {
      capture: async (id, params) => { calls.captures.push({ id, ...params }); return { id, latest_charge: { id: 'ch_1', transfer: 'tr_auto' } }; },
      cancel: async (id) => { calls.cancels.push(id); return { id, status: 'canceled' }; },
    },
    refunds: { create: async (p) => { calls.refunds.push(p); return { id: 're_1' }; } },
    transfers: { create: async (p) => { calls.transfers.push(p); return { id: 'tr_1' }; } },
  };
}

async function fundedLoad(route = 'direct') {
  const shipper = await createTestUser({ role: 'shipper' });
  const carrier = await createTestUser({ role: 'carrier' });
  await User.updateOne({ _id: carrier._id }, { $set: { 'stripe.connectAccountId': 'acct_1' } });
  const load = await createTestLoad(shipper._id, { status: 'resolved', acceptedBy: carrier._id, escrowPaymentIntentId: 'pi_escrow_1' });
  const payment = await Payment.create({
    loadId: load._id, shipperId: shipper._id, carrierId: carrier._id,
    amountCents: 100000, platformFeeCents: 2000, carrierPayoutCents: 98000,
    amount: 1000, platformFee: 20, carrierPayout: 980,
    status: 'in_escrow', route, stripePaymentIntentId: 'pi_escrow_1',
  });
  return { load, payment };
}

describe('freightPayment.settleDispute', () => {
  test('without Stripe nothing happens', async () => {
    const { load } = await fundedLoad();
    expect(await freightPayment.settleDispute(load._id, 60)).toMatchObject({ ok: false, code: 'stripe_unavailable' });
  });

  test('a load with no card hold is left alone', async () => {
    const shipper = await createTestUser({ role: 'shipper' });
    const load = await createTestLoad(shipper._id, { status: 'resolved' });
    expect(await freightPayment.settleDispute(load._id, 60, fakeStripe())).toMatchObject({ ok: false, code: 'no_escrow' });
  });

  test('60% to the carrier: only that share is charged, straight to the carrier; nothing is refunded', async () => {
    const { load, payment } = await fundedLoad();
    const stripe = fakeStripe();
    const r = await freightPayment.settleDispute(load._id, 60, stripe);
    expect(r).toMatchObject({ ok: true, carrierShareCents: 60000, releasedCents: 40000, status: 'released' });
    expect(stripe.calls.captures).toHaveLength(1);
    expect(stripe.calls.captures[0]).toMatchObject({ id: 'pi_escrow_1', amount_to_capture: 60000, application_fee_amount: 1200 });
    expect(stripe.calls.refunds).toHaveLength(0);
    expect(stripe.calls.transfers).toHaveLength(0); // Stripe pays the carrier as part of the charge
    expect(await Payment.findById(payment._id)).toMatchObject({ status: 'released', amountCents: 60000, platformFeeCents: 1200, carrierPayoutCents: 58800, stripeTransferId: 'tr_auto' });
  });

  test('a hold collected by the platform: the share is charged, then sent to the carrier', async () => {
    const { load, payment } = await fundedLoad('platform');
    const stripe = fakeStripe();
    const r = await freightPayment.settleDispute(load._id, 100, stripe);
    expect(r).toMatchObject({ ok: true, releasedCents: 0, status: 'released' });
    expect(stripe.calls.captures[0].application_fee_amount).toBeUndefined();
    expect(stripe.calls.transfers[0]).toMatchObject({ amount: 98000, destination: 'acct_1', source_transaction: 'ch_1' });
    expect((await Payment.findById(payment._id)).stripeTransferId).toBe('tr_1');
  });

  test('carrier at fault (0%): the hold is released, nothing is charged', async () => {
    const { load, payment } = await fundedLoad();
    const stripe = fakeStripe();
    const r = await freightPayment.settleDispute(load._id, 0, stripe);
    expect(r).toMatchObject({ ok: true, carrierShareCents: 0, releasedCents: 100000 });
    expect(stripe.calls.cancels).toEqual(['pi_escrow_1']);
    expect(stripe.calls.captures).toHaveLength(0);
    expect((await Payment.findById(payment._id)).status).toBe('cancelled');
  });
});
