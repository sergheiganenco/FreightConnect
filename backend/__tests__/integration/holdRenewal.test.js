/**
 * freightPayment.renewHold and the job that calls it: a card hold older than HOLD_RENEW_DAYS is
 * replaced by a fresh one on the same card, new hold first, old one released after.
 * Stripe is injected so the calls can be inspected.
 */
require('../setup');
const { createTestUser, createTestLoad } = require('../helpers');
const Payment = require('../../models/Payment');
const Load = require('../../models/Load');
const Notification = require('../../models/Notification');
const freightPayment = require('../../services/freightPayment');

function fakeStripe({ decline = false } = {}) {
  const calls = { creates: [], cancels: [] };
  return {
    calls,
    paymentIntents: {
      retrieve: async (id) => ({ id, customer: 'cus_1', payment_method: 'pm_1', metadata: { type: 'freight_escrow' }, transfer_data: { destination: 'acct_1' } }),
      create: async (params) => {
        if (decline) throw new Error('Your card was declined.');
        calls.creates.push(params);
        return { id: 'pi_new', status: 'requires_capture', latest_charge: 'ch_new' };
      },
      cancel: async (id) => { calls.cancels.push(id); return { id, status: 'canceled' }; },
    },
  };
}

async function heldLoad(route = 'direct') {
  const shipper = await createTestUser({ role: 'shipper' });
  const carrier = await createTestUser({ role: 'carrier' });
  const load = await createTestLoad(shipper._id, { status: 'accepted', acceptedBy: carrier._id, escrowFunded: true, escrowPaymentIntentId: 'pi_old' });
  const payment = await Payment.create({
    loadId: load._id, shipperId: shipper._id, carrierId: carrier._id,
    amountCents: 100000, platformFeeCents: 2000, carrierPayoutCents: 98000,
    amount: 1000, platformFee: 20, carrierPayout: 980,
    status: 'in_escrow', route, stripePaymentIntentId: 'pi_old',
  });
  return { load, payment, shipper };
}

describe('freightPayment.renewHold', () => {
  test('a new hold is made on the same card and route, then the old one is released', async () => {
    const { load, payment } = await heldLoad();
    const stripe = fakeStripe();
    expect(await freightPayment.renewHold(payment._id, stripe)).toMatchObject({ ok: true, paymentIntentId: 'pi_new' });
    expect(stripe.calls.creates[0]).toMatchObject({
      amount: 100000, capture_method: 'manual', customer: 'cus_1', payment_method: 'pm_1', off_session: true, confirm: true,
      transfer_data: { destination: 'acct_1' }, application_fee_amount: 2000,
    });
    expect(stripe.calls.cancels).toEqual(['pi_old']);
    const after = await Payment.findById(payment._id);
    expect(after).toMatchObject({ status: 'in_escrow', stripePaymentIntentId: 'pi_new' });
    expect(after.holdRenewedAt).toBeTruthy();
    expect((await Load.findById(load._id)).escrowPaymentIntentId).toBe('pi_new');
  });

  test('a hold collected by the platform is renewed without a destination', async () => {
    const { payment } = await heldLoad('platform');
    const stripe = fakeStripe();
    await freightPayment.renewHold(payment._id, stripe);
    expect(stripe.calls.creates[0].transfer_data).toBeUndefined();
    expect(stripe.calls.creates[0].application_fee_amount).toBeUndefined();
  });

  test('a declined card keeps the old hold and tells the shipper', async () => {
    const { payment, shipper } = await heldLoad();
    const stripe = fakeStripe({ decline: true });
    expect(await freightPayment.renewHold(payment._id, stripe)).toMatchObject({ ok: false, code: 'renew_failed' });
    expect(stripe.calls.cancels).toHaveLength(0);
    const after = await Payment.findById(payment._id);
    expect(after).toMatchObject({ status: 'in_escrow', stripePaymentIntentId: 'pi_old' });
    expect(after.holdRenewFailedAt).toBeTruthy();
    expect(await Notification.countDocuments({ userId: shipper._id, type: 'payment:hold_renew_failed' })).toBe(1);
  });

  test('a cancelled or re-booked load never gets a new hold', async () => {
    const cancelled = await heldLoad();
    await Load.updateOne({ _id: cancelled.load._id }, { status: 'cancelled' });
    const rebooked = await heldLoad();
    await Load.updateOne({ _id: rebooked.load._id }, { acceptedBy: (await createTestUser({ role: 'carrier' }))._id });
    const stripe = fakeStripe();
    for (const { payment } of [cancelled, rebooked]) {
      expect(await freightPayment.renewHold(payment._id, stripe)).toMatchObject({ ok: false, code: 'not_held' });
    }
    expect(stripe.calls.creates).toHaveLength(0);
  });

  test('if the old hold was charged meanwhile, the new one is cancelled and the old one kept', async () => {
    const { load, payment } = await heldLoad();
    const stripe = fakeStripe();
    stripe.paymentIntents.cancel = async (id) => {
      stripe.calls.cancels.push(id);
      if (id === 'pi_old') throw new Error('This PaymentIntent has already been captured.');
      return { id, status: 'canceled' };
    };
    expect(await freightPayment.renewHold(payment._id, stripe)).toMatchObject({ ok: false, code: 'not_held' });
    expect(stripe.calls.cancels).toEqual(['pi_old', 'pi_new']);
    expect((await Payment.findById(payment._id)).stripePaymentIntentId).toBe('pi_old');
    expect((await Load.findById(load._id)).escrowPaymentIntentId).toBe('pi_old');
  });

  test('a payment that is no longer a hold is left alone', async () => {
    const { payment } = await heldLoad();
    await Payment.updateOne({ _id: payment._id }, { status: 'released' });
    const stripe = fakeStripe();
    expect(await freightPayment.renewHold(payment._id, stripe)).toMatchObject({ ok: false, code: 'not_held' });
    expect(stripe.calls.creates).toHaveLength(0);
  });
});

describe('the settlement job picks the holds to renew', () => {
  test('only holds older than the limit, and never one whose card already refused', async () => {
    const { runSettlement } = require('../../jobs/paymentSettlementMonitor');
    const renewHold = jest.spyOn(freightPayment, 'renewHold').mockResolvedValue({ ok: true });
    const old = new Date(Date.now() - (freightPayment.HOLD_RENEW_DAYS + 1) * 24 * 3600 * 1000);
    const setCreated = (p, extra = {}) => Payment.collection.updateOne({ _id: p._id }, { $set: { createdAt: old, ...extra } });

    await heldLoad();                                                    // new hold
    const { payment: due } = await heldLoad();                           // old hold
    await setCreated(due);
    const { payment: renewed } = await heldLoad();                       // old, but renewed yesterday
    await setCreated(renewed, { holdRenewedAt: new Date(Date.now() - 24 * 3600 * 1000) });
    const { payment: refused } = await heldLoad();                       // old, card already refused
    await setCreated(refused, { holdRenewFailedAt: new Date() });

    expect(await runSettlement()).toMatchObject({ renewed: 1 });
    expect(renewHold.mock.calls.map((c) => String(c[0]))).toEqual([String(due._id)]);
    renewHold.mockRestore();
  });
});
