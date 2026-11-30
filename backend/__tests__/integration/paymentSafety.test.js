/**
 * Integration: money records never say something that did not happen.
 * - an accessorial transfer never marks the freight payment released; refunded/disputed payments are never overwritten
 * - a leftover hold from an earlier booking is cancelled, not reused for a different carrier or amount
 * - a captured payment whose payout has not gone out appears on the operations desk
 */
process.env.STRIPE_SECRET_KEY = 'sk_test_fake';
const mockStripe = {
  customers: { create: jest.fn(async () => ({ id: 'cus_1' })) },
  paymentIntents: {
    create: jest.fn(async (args, opts) => ({ id: `pi_${mockStripe.paymentIntents.create.mock.calls.length}`, client_secret: 'secret', args, opts })),
    cancel: jest.fn(async () => ({ status: 'canceled' })),
    capture: jest.fn(async (id) => ({ id, amount: 100000, latest_charge: 'ch_1', metadata: {} })),
  },
  refunds: { create: jest.fn(async (p) => ({ id: 're_1', amount: p.amount })) },
  transfers: { create: jest.fn(async () => ({ id: 'tr_tonu' })) },
};
jest.mock('stripe', () => () => mockStripe);

require('../setup');
const Payment = require('../../models/Payment');
const Load = require('../../models/Load');
const { createTestUser, createTestLoad } = require('../helpers');
const { handleWebhookEvent } = require('../../services/webhookHandler');
const freightPayment = require('../../services/freightPayment');
const desk = require('../../services/opsDesk');

let n = 0;
const transferEvent = (metadata) => ({ id: `evt_${Date.now()}_${n += 1}`, type: 'transfer.created', data: { object: { id: `tr_${n}`, amount: 5000, metadata } } });

async function scene(status, extra = {}) {
  const shipper = await createTestUser({ role: 'shipper' });
  const carrier = await createTestUser({ role: 'carrier' });
  const load = await createTestLoad(shipper._id, { status: 'accepted', acceptedBy: carrier._id, rate: 1000 });
  const payment = await Payment.create({
    loadId: load._id, shipperId: shipper._id, carrierId: carrier._id, amountCents: 100000, platformFeeCents: 2000, carrierPayoutCents: 98000,
    amount: 1000, platformFee: 20, carrierPayout: 980, status, stripePaymentIntentId: `pi_old_${Date.now()}_${n += 1}`, ...extra,
  });
  return { shipper, carrier, load, payment };
}
const statusOf = async (p) => (await Payment.findById(p._id)).status;

test('an accessorial transfer never releases the freight payment; refunded and disputed payments stay as they are', async () => {
  const held = await scene('in_escrow');
  await handleWebhookEvent(transferEvent({ loadId: String(held.load._id), accessorialType: 'detention' }));
  expect(await statusOf(held.payment)).toBe('in_escrow');

  for (const s of ['refunded', 'disputed', 'cancelled']) {
    const x = await scene(s);
    await handleWebhookEvent(transferEvent({ loadId: String(x.load._id), paymentIntentId: x.payment.stripePaymentIntentId }));
    expect(await statusOf(x.payment)).toBe(s);
  }

  // the real freight payout still does
  const cap = await scene('captured');
  await handleWebhookEvent(transferEvent({ loadId: String(cap.load._id), paymentIntentId: cap.payment.stripePaymentIntentId, type: 'carrier_payout' }));
  expect(await statusOf(cap.payment)).toBe('released');
});

test('a leftover hold from an earlier booking is cancelled and replaced; a hold for this booking is reused', async () => {
  const { load, payment, shipper } = await scene('pending');
  // same carrier, same amount: reuse, and the load points at it again
  const same = await freightPayment.createHold(load._id);
  expect(same.paymentIntentId).toBe(payment.stripePaymentIntentId);
  expect((await Load.findById(load._id)).escrowPaymentIntentId).toBe(payment.stripePaymentIntentId);
  expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled();

  // rebooked to another carrier at another rate
  const other = await createTestUser({ role: 'carrier' });
  await Load.updateOne({ _id: load._id }, { $set: { acceptedBy: other._id, rate: 1200, rateCents: 120000 } });
  const fresh = await freightPayment.createHold(load._id);
  expect(mockStripe.paymentIntents.cancel).toHaveBeenCalledWith(payment.stripePaymentIntentId, expect.anything());
  expect(await statusOf(payment)).toBe('cancelled');
  expect(fresh.paymentIntentId).not.toBe(payment.stripePaymentIntentId);
  const created = await Payment.findOne({ stripePaymentIntentId: fresh.paymentIntentId });
  expect(created.amountCents).toBe(120000);
  expect(String(created.carrierId)).toBe(String(other._id));
  expect(String(created.shipperId)).toBe(String(shipper._id));
  const [args, opts] = mockStripe.paymentIntents.create.mock.calls[0];
  expect(args.amount).toBe(120000);
  expect(args.capture_method).toBe('manual');
  expect(opts.idempotencyKey).toMatch(/_120000_1$/); // amount + number of earlier payments

  // if the old hold cannot be cancelled, nothing new is created and the old record is left alone
  const stuck = await scene('pending');
  await Load.updateOne({ _id: stuck.load._id }, { $set: { rate: 500, rateCents: 50000 } });
  mockStripe.paymentIntents.cancel.mockRejectedValueOnce(new Error('stripe down'));
  const before = mockStripe.paymentIntents.create.mock.calls.length;
  const r = await freightPayment.createHold(stuck.load._id);
  expect(r.funded).toBe(false);
  expect(r.error).toMatch(/could not be cancelled/);
  expect(await statusOf(stuck.payment)).toBe('pending');
  expect(mockStripe.paymentIntents.create.mock.calls.length).toBe(before);
});

test('a captured payment whose payout has not gone out is the most urgent case on the desk', async () => {
  const { payment } = await scene('captured');
  expect((await desk.collectCases({})).find((c) => c.kind === 'payout')).toBeUndefined(); // under an hour: normal
  await Payment.collection.updateOne({ _id: payment._id }, { $set: { updatedAt: new Date(Date.now() - 3 * 60 * 60 * 1000) } });
  const [first] = await desk.collectCases({});
  expect(first.kind).toBe('payout');
  expect(first.severity).toBe('critical');
  expect(first.title).toMatch(/\$980\.00/);
});

describe('cancelled-truck fee', () => {
  const express = require('express');
  const request = require('supertest');
  const User = require('../../models/User');
  const { generateToken } = require('../helpers');
  const app = express();
  app.use(express.json());
  app.use('/api/loads', require('../../routes/loadRoutes')({ to: () => ({ emit: () => {} }), emit: () => {} }));
  const cancel = (load, user) => request(app).put(`/api/loads/${load._id}/cancel`).set('Authorization', `Bearer ${generateToken(user)}`).send({ reason: 'plans changed' });
  const tonuOf = async (load) => (await Load.findById(load._id)).accessorialCharges.find((c) => c.type === 'tonu');
  const withCard = (shipper) => User.updateOne({ _id: shipper._id }, { $set: { stripe: { customerId: 'cus_1', defaultPaymentMethodId: 'pm_1', accessorialMandate: { acceptedAt: new Date() } } } });
  afterEach(() => { delete process.env.ENABLE_TONU_COLLECTION; });

  test('always recorded on the load; with the switch off nothing is charged or paid', async () => {
    const { shipper, load } = await scene('cancelled');
    await withCard(shipper);
    const before = mockStripe.paymentIntents.create.mock.calls.length;
    const r = await cancel(load, shipper);
    expect(r.status).toBe(200);
    expect(r.body.tonuFeeCents).toBe(25000);
    const c = await tonuOf(load);
    expect(c).toMatchObject({ amountCents: 25000, status: 'pending', source: 'system_tonu' });
    expect(mockStripe.paymentIntents.create.mock.calls.length).toBe(before);
    expect(mockStripe.transfers.create).not.toHaveBeenCalled();
  });

  test('switch on: collected from the shipper, then paid to the carrier; never paid when the card fails or there is no payout account', async () => {
    process.env.ENABLE_TONU_COLLECTION = 'true';
    // card declined: stays pending, carrier not paid
    const declined = await scene('cancelled');
    await withCard(declined.shipper);
    mockStripe.paymentIntents.create.mockRejectedValueOnce(Object.assign(new Error('Your card was declined.'), { code: 'card_declined' }));
    await cancel(declined.load, declined.shipper);
    expect((await tonuOf(declined.load)).status).toBe('pending');
    expect(mockStripe.transfers.create).not.toHaveBeenCalled();

    // collected, but the carrier has no payout account: approved, NOT paid
    const noAccount = await scene('cancelled');
    await withCard(noAccount.shipper);
    mockStripe.paymentIntents.create.mockResolvedValueOnce({ id: 'pi_tonu_1', status: 'succeeded' });
    await cancel(noAccount.load, noAccount.shipper);
    expect(await tonuOf(noAccount.load)).toMatchObject({ status: 'approved', shipperPaymentStatus: 'collected' });
    expect(mockStripe.transfers.create).not.toHaveBeenCalled();
    expect((await desk.collectCases({})).some((c) => c.kind === 'payout' && /Collected fee not paid/.test(c.title))).toBe(true); // visible, not silent

    // collected straight into the carrier's own account: paid, and the platform never held the money
    const ok = await scene('cancelled');
    await withCard(ok.shipper);
    await User.updateOne({ _id: ok.carrier._id }, { $set: { 'stripe.connectAccountId': 'acct_1' } });
    mockStripe.paymentIntents.create.mockResolvedValueOnce({ id: 'pi_tonu_2', status: 'succeeded' });
    await cancel(ok.load, ok.shipper);
    expect(await tonuOf(ok.load)).toMatchObject({ status: 'paid', shipperPaymentStatus: 'collected', shipperPaymentRoute: 'direct' });
    expect(mockStripe.transfers.create).not.toHaveBeenCalled();
    const [args] = mockStripe.paymentIntents.create.mock.calls.at(-1);
    expect(args).toMatchObject({ amount: 25000, off_session: true, customer: 'cus_1', transfer_data: { destination: 'acct_1' } });
  });

  test('a factored carrier is never paid direct: the platform collects and the fee is owed to the factor', async () => {
    process.env.ENABLE_TONU_COLLECTION = 'true';
    const { shipper, carrier, load } = await scene('cancelled');
    await withCard(shipper);
    await User.updateOne({ _id: carrier._id }, { $set: { 'stripe.connectAccountId': 'acct_1' } });
    await require('../../models/FactoringAssignment').create({ carrier: carrier._id, factorCompanyName: 'Apex Capital', status: 'active' });
    mockStripe.paymentIntents.create.mockResolvedValueOnce({ id: 'pi_tonu_3', status: 'succeeded' });
    await cancel(load, shipper);
    expect(mockStripe.paymentIntents.create.mock.calls.at(-1)[0].transfer_data).toBeUndefined();
    expect(mockStripe.transfers.create).not.toHaveBeenCalled();
    expect(await tonuOf(load)).toMatchObject({ status: 'approved', shipperPaymentRoute: 'platform' });
    const owed = await require('../../models/LedgerEntry').findOne({ loadId: load._id, entryType: 'factor_remit' });
    expect(owed.description).toMatch(/Apex Capital/);
  });

  test('payments on: an approved charge is never paid out before the shipper has paid it', async () => {
    const { shipper, carrier, load } = await scene('in_escrow');
    await User.updateOne({ _id: carrier._id }, { $set: { 'stripe.connectAccountId': 'acct_1' } });
    await Load.updateOne({ _id: load._id }, { $push: { accessorialCharges: { type: 'lumper', amountCents: 9000, status: 'pending', requestedBy: carrier._id } } });
    const chargeId = (await Load.findById(load._id)).accessorialCharges[0]._id;
    const r = await request(app).put(`/api/loads/${load._id}/accessorials/${chargeId}/approve`).set('Authorization', `Bearer ${generateToken(shipper)}`).send({});
    expect(r.status).toBe(200);
    expect((await Load.findById(load._id)).accessorialCharges[0].status).toBe('approved'); // approved, not paid
    expect(mockStripe.transfers.create).not.toHaveBeenCalled();
    const settle = await require('../../services/accessorialPayment').settleAccessorialCharge(load._id, chargeId);
    expect(settle).toMatchObject({ ok: false, code: 'not_collected' });
  });

  test('no fee when the carrier cancels, or when the load was never booked', async () => {
    const a = await scene('cancelled');
    await cancel(a.load, a.carrier);
    expect(await tonuOf(a.load)).toBeUndefined();
    const b = await scene('cancelled');
    await Load.updateOne({ _id: b.load._id }, { $set: { status: 'open', acceptedBy: null } });
    await cancel(b.load, b.shipper);
    expect(await tonuOf(b.load)).toBeUndefined();
  });
});

test('price breakdown: the same whole-cent numbers for both sides, and they always add up', async () => {
  const express = require('express');
  const request = require('supertest');
  const { generateToken } = require('../helpers');
  const app = express();
  app.use('/api/payments', require('../../routes/paymentRoutes'));
  const user = await createTestUser({ role: 'carrier' });
  const get = (q, u = user) => request(app).get(`/api/payments/price-breakdown${q}`).set('Authorization', `Bearer ${generateToken(u)}`);
  expect((await request(app).get('/api/payments/price-breakdown?amountCents=1000')).status).toBe(401);
  for (const bad of ['', '?amountCents=abc', '?amountCents=10.5', '?amountCents=0', '?amountCents=-5']) expect((await get(bad)).status).toBe(400);
  for (const cents of [240000, 3333, 101, 1]) {
    const { body } = await get(`?amountCents=${cents}`);
    expect(body.shipperPaysCents).toBe(cents);
    expect(Number.isInteger(body.platformFeeCents)).toBe(true);
    expect(body.platformFeeCents + body.carrierReceivesCents).toBe(cents);
  }
  expect((await get('?amountCents=240000')).body).toMatchObject({ platformFeeCents: 4800, carrierReceivesCents: 235200, feePercent: 2 });
});

describe('carrier payout that did not go out, and dispute splits', () => {
  const express = require('express');
  const request = require('supertest');
  const User = require('../../models/User');
  const { generateToken } = require('../helpers');
  const withAccount = (carrier) => User.updateOne({ _id: carrier._id }, { $set: { 'stripe.connectAccountId': 'acct_9' } });
  const fresh = (p) => Payment.findById(p._id);
  beforeEach(() => { mockStripe.transfers.create.mockClear(); mockStripe.refunds.create.mockClear(); });

  test('a transfer that fails after the charge is reported as captured, then retried once and only once', async () => {
    const { carrier, load, payment } = await scene('in_escrow');
    await Load.updateOne({ _id: load._id }, { $set: { status: 'delivered' } });
    mockStripe.paymentIntents.capture.mockClear();
    expect((await freightPayment.settle(payment._id)).code).toBe('no_payout_account'); // carrier not set up: the card is not charged
    expect(mockStripe.paymentIntents.capture).not.toHaveBeenCalled();

    await withAccount(carrier);
    mockStripe.transfers.create.mockRejectedValueOnce(new Error('insufficient funds'));
    expect(await freightPayment.settle(payment._id)).toMatchObject({ ok: true, status: 'captured' });
    expect(await fresh(payment)).toMatchObject({ status: 'captured', stripeChargeId: 'ch_1', payoutRoute: 'carrier' });

    const paid = await freightPayment.payoutCaptured(payment._id);
    expect(paid).toMatchObject({ ok: true, payoutCents: 98000 });
    const [args, opts] = mockStripe.transfers.create.mock.calls.at(-1);
    expect(args).toMatchObject({ amount: 98000, destination: 'acct_9', source_transaction: 'ch_1' });
    expect(opts.idempotencyKey).toBe(`payout_${payment._id}`);
    expect((await fresh(payment)).status).toBe('released');
    expect((await freightPayment.payoutCaptured(payment._id)).code).toBe('not_payable'); // never twice
    expect(mockStripe.transfers.create).toHaveBeenCalledTimes(2);
  });

  test('only an admin can send a stuck payout', async () => {
    const app = express();
    app.use('/api/payments', require('../../routes/paymentRoutes'));
    const { carrier, payment } = await scene('captured', { stripeChargeId: 'ch_1' });
    await withAccount(carrier);
    const post = (u, id = payment._id) => request(app).post(`/api/payments/${id}/retry-payout`).set('Authorization', `Bearer ${generateToken(u)}`);
    expect((await post(carrier)).status).toBe(403);
    const admin = await createTestUser({ role: 'admin' });
    expect((await post(admin, 'nope')).status).toBe(400);
    expect((await post(admin)).status).toBe(200);
    expect((await fresh(payment)).status).toBe('released');
    expect((await post(admin)).status).toBe(409);
  });

  test('dispute split: only the share owed to the carrier is charged, it is paid less the fee, record says so', async () => {
    const { carrier, load, payment } = await scene('in_escrow');
    await Load.updateOne({ _id: load._id }, { $set: { escrowPaymentIntentId: payment.stripePaymentIntentId } });
    await withAccount(carrier);
    const r = await freightPayment.settleDispute(load._id, 60);
    expect(r).toMatchObject({ ok: true, carrierShareCents: 60000, releasedCents: 40000 });
    expect(mockStripe.paymentIntents.capture.mock.calls.at(-1)[1]).toMatchObject({ amount_to_capture: 60000 });
    expect(mockStripe.refunds.create).not.toHaveBeenCalled();
    expect(mockStripe.transfers.create.mock.calls[0][0]).toMatchObject({ amount: 58800, destination: 'acct_9' });
    expect(await fresh(payment)).toMatchObject({ status: 'released', amountCents: 60000, platformFeeCents: 1200, carrierPayoutCents: 58800 });

    // carrier at fault: the hold is released, nothing is charged or sent
    const zero = await scene('in_escrow');
    await Load.updateOne({ _id: zero.load._id }, { $set: { escrowPaymentIntentId: zero.payment.stripePaymentIntentId } });
    await withAccount(zero.carrier);
    mockStripe.transfers.create.mockClear();
    await freightPayment.settleDispute(zero.load._id, 0);
    expect((await fresh(zero.payment)).status).toBe('cancelled');
    expect(mockStripe.transfers.create).not.toHaveBeenCalled();

    // money already paid out: nothing is changed automatically
    const done = await scene('released');
    await Load.updateOne({ _id: done.load._id }, { $set: { escrowPaymentIntentId: done.payment.stripePaymentIntentId } });
    expect((await freightPayment.settleDispute(done.load._id, 50)).code).toBe('not_in_escrow');
    expect((await fresh(done.payment)).status).toBe('released');
  });
});

test('a payout assigned to a factoring company is never sent to the carrier later, even after the notice is gone', async () => {
  const User = require('../../models/User');
  const { carrier, payment } = await scene('captured', { stripeChargeId: 'ch_1', payoutRoute: 'factor' });
  await User.updateOne({ _id: carrier._id }, { $set: { 'stripe.connectAccountId': 'acct_9' } }); // no notice on file now
  mockStripe.transfers.create.mockClear();
  expect((await freightPayment.payoutCaptured(payment._id)).code).toBe('held_for_factoring');
  expect(mockStripe.transfers.create).not.toHaveBeenCalled();
  await Payment.collection.updateOne({ _id: payment._id }, { $set: { updatedAt: new Date(Date.now() - 3 * 60 * 60 * 1000) } });
  const c = (await desk.collectCases({})).find((x) => String(x.id) === String(payment._id));
  expect(c.kind).toBe('payout');
  expect(c.retryPayoutId).toBeUndefined(); // shown, but with no send button
});

describe('desk: factoring payouts and uncollected holds', () => {
  const express = require('express');
  const request = require('supertest');
  const LedgerEntry = require('../../models/LedgerEntry');
  const { generateToken } = require('../helpers');
  const app = express();
  app.use(express.json());
  app.use('/api/payments', require('../../routes/paymentRoutes'));
  const old = (p) => Payment.collection.updateOne({ _id: p._id }, { $set: { updatedAt: new Date(Date.now() - 3 * 60 * 60 * 1000) } });

  test('a factoring payout is closed by an admin with a reference, once, and the ledger balances', async () => {
    const { carrier, payment } = await scene('captured', { stripeChargeId: 'ch_1', payoutRoute: 'factor' });
    await old(payment);
    expect((await desk.collectCases({})).find((c) => String(c.id) === String(payment._id)).factorPaidId).toBeDefined();
    const admin = await createTestUser({ role: 'admin' });
    const post = (u, body, id = payment._id) => request(app).post(`/api/payments/${id}/factor-paid`).set('Authorization', `Bearer ${generateToken(u)}`).send(body);
    expect((await post(carrier, { reference: 'ACH 1' })).status).toBe(403);
    expect((await post(admin, {})).status).toBe(400);
    expect((await post(admin, { reference: { $gt: '' } })).status).toBe(400);
    mockStripe.transfers.create.mockClear();
    expect((await post(admin, { reference: 'ACH 20261124-7' })).status).toBe(200);
    expect(mockStripe.transfers.create).not.toHaveBeenCalled(); // records only, moves no money
    expect(await Payment.findById(payment._id)).toMatchObject({ status: 'released', factorPaidRef: 'ACH 20261124-7' });
    expect((await post(admin, { reference: 'again' })).status).toBe(409);
    const entries = await LedgerEntry.find({ transactionId: `factor_paid_${payment._id}` });
    expect(entries.map((e) => `${e.direction}:${e.account}:${e.amountCents}`).sort()).toEqual(['credit:escrow_holding:98000', 'debit:factor_payable:98000']);
    expect((await desk.collectCases({})).some((c) => String(c.id) === String(payment._id))).toBe(false);

    // a payout that is not a factoring one cannot be closed this way
    const plain = await scene('captured', { stripeChargeId: 'ch_1' });
    expect((await post(admin, { reference: 'ACH 2' }, plain.payment._id)).status).toBe(409);
  });

  test('a delivered load whose card hold was never collected is on the desk; an undelivered one is not', async () => {
    const waiting = await scene('in_escrow');
    const delivered = await scene('in_escrow');
    await Load.updateOne({ _id: delivered.load._id }, { $set: { status: 'delivered' } });
    const cases = await desk.collectCases({});
    expect(cases.some((c) => String(c.id) === String(waiting.payment._id))).toBe(false);
    const c = cases.find((x) => String(x.id) === String(delivered.payment._id));
    expect(c).toMatchObject({ kind: 'payout', severity: 'critical' });
    expect(c.title).toMatch(/has not been charged: \$1,000\.00/);
  });
});

describe('money goes straight to the carrier', () => {
  const User = require('../../models/User');
  const FactoringAssignment = require('../../models/FactoringAssignment');
  const withAccount = (carrier) => User.updateOne({ _id: carrier._id }, { $set: { 'stripe.connectAccountId': 'acct_7' } });
  const booked = async () => {
    const shipper = await createTestUser({ role: 'shipper' });
    const carrier = await createTestUser({ role: 'carrier' });
    const load = await createTestLoad(shipper._id, { status: 'accepted', acceptedBy: carrier._id, rate: 1000 });
    return { shipper, carrier, load };
  };
  const lastHold = () => mockStripe.paymentIntents.create.mock.calls.at(-1)[0];
  beforeEach(() => { mockStripe.paymentIntents.capture.mockClear(); mockStripe.transfers.create.mockClear(); });

  test('the hold is made for the carrier\'s own account, with only the fee for the platform', async () => {
    const { carrier, load } = await booked();
    await withAccount(carrier);
    const hold = await freightPayment.createHold(load._id);
    expect(lastHold()).toMatchObject({ amount: 100000, capture_method: 'manual', transfer_data: { destination: 'acct_7' }, application_fee_amount: 2000 });
    const payment = await Payment.findOne({ stripePaymentIntentId: hold.paymentIntentId });
    expect(payment.route).toBe('direct');

    // charged after delivery: Stripe pays the carrier as part of the charge, the platform sends nothing itself
    await Payment.updateOne({ _id: payment._id }, { $set: { status: 'in_escrow' } });
    await Load.updateOne({ _id: load._id }, { $set: { status: 'delivered' } });
    expect(await freightPayment.settle(payment._id)).toMatchObject({ ok: true, status: 'released' });
    expect(mockStripe.paymentIntents.capture.mock.calls[0][1]).toMatchObject({ amount_to_capture: 100000, application_fee_amount: 2000 });
    expect(mockStripe.transfers.create).not.toHaveBeenCalled();
    expect((await freightPayment.settle(payment._id)).code).toBe('not_payable'); // never twice
  });

  test('no payout account yet, or a factoring notice on file: the platform collects', async () => {
    const a = await booked();
    await freightPayment.createHold(a.load._id);
    expect(lastHold().transfer_data).toBeUndefined();

    const b = await booked();
    await withAccount(b.carrier);
    await FactoringAssignment.create({ carrier: b.carrier._id, factorCompanyName: 'Apex Capital', status: 'active' });
    const hold = await freightPayment.createHold(b.load._id);
    expect(lastHold().transfer_data).toBeUndefined();
    expect((await Payment.findOne({ stripePaymentIntentId: hold.paymentIntentId })).route).toBe('platform');
  });

  test('a factoring notice that arrives after booking: the carrier gets nothing from the charge, the factor is owed', async () => {
    const { carrier, load } = await booked();
    await withAccount(carrier);
    const hold = await freightPayment.createHold(load._id);
    const payment = await Payment.findOne({ stripePaymentIntentId: hold.paymentIntentId });
    await Payment.updateOne({ _id: payment._id }, { $set: { status: 'in_escrow' } });
    await Load.updateOne({ _id: load._id }, { $set: { status: 'delivered' } });
    await FactoringAssignment.create({ carrier: carrier._id, factorCompanyName: 'Apex Capital', status: 'active' });

    expect(await freightPayment.settle(payment._id)).toMatchObject({ ok: true, status: 'captured' });
    expect(mockStripe.paymentIntents.capture.mock.calls[0][1].application_fee_amount).toBe(100000); // all of it stays off the carrier's account
    expect(mockStripe.transfers.create).not.toHaveBeenCalled();
    expect(await Payment.findById(payment._id)).toMatchObject({ status: 'captured', payoutRoute: 'factor' });
  });

  test('a delivered load inside its hold window is not a case on the desk; one past it is', async () => {
    const inside = await scene('in_escrow', { captureAfter: new Date(Date.now() + 3600 * 1000) });
    const overdue = await scene('in_escrow', { captureAfter: new Date(Date.now() - 3 * 3600 * 1000) });
    await Load.updateMany({ _id: { $in: [inside.load._id, overdue.load._id] } }, { $set: { status: 'delivered' } });
    const cases = await desk.collectCases({});
    expect(cases.some((c) => String(c.id) === String(inside.payment._id))).toBe(false);
    expect(cases.some((c) => String(c.id) === String(overdue.payment._id))).toBe(true);
  });
});

test('a card hold confirmed after the load was already delivered still starts the window before the charge', async () => {
  const late = await scene('pending');
  await Load.updateOne({ _id: late.load._id }, { $set: { status: 'delivered' } });
  const early = await scene('pending');
  const confirmed = (p) => handleWebhookEvent({ id: `evt_hold_${p._id}`, type: 'payment_intent.amount_capturable_updated', data: { object: { id: p.stripePaymentIntentId, amount: 100000, metadata: {} } } });
  await confirmed(late.payment);
  await confirmed(early.payment);
  expect(await Payment.findById(late.payment._id)).toMatchObject({ status: 'in_escrow', captureAfter: expect.any(Date) });
  expect(await Payment.findById(early.payment._id)).toMatchObject({ status: 'in_escrow', captureAfter: null }); // not delivered: no clock yet
});

test('late or partial Stripe events do not undo a held or charged payment; the card secret stays out of queries', async () => {
  const held = await scene('in_escrow');
  const pi = { id: held.payment.stripePaymentIntentId, metadata: {} };
  await handleWebhookEvent({ id: `evt_fail_${held.payment._id}`, type: 'payment_intent.payment_failed', data: { object: pi } });
  expect(await statusOf(held.payment)).toBe('in_escrow');

  const paid = await scene('released');
  await handleWebhookEvent({ id: `evt_cancel_${paid.payment._id}`, type: 'payment_intent.canceled', data: { object: { id: paid.payment.stripePaymentIntentId, metadata: {} } } });
  expect(await statusOf(paid.payment)).toBe('released');

  await Payment.updateOne({ _id: paid.payment._id }, { $set: { stripeChargeId: 'ch_partial', stripeClientSecret: 'secret_x' } });
  await handleWebhookEvent({ id: `evt_refund_${paid.payment._id}`, type: 'charge.refunded', data: { object: { id: 'ch_partial', refunded: false, amount_refunded: 500 } } });
  expect(await statusOf(paid.payment)).toBe('released');
  await handleWebhookEvent({ id: `evt_refund2_${paid.payment._id}`, type: 'charge.refunded', data: { object: { id: 'ch_partial', refunded: true, amount_refunded: 100000 } } });
  expect(await statusOf(paid.payment)).toBe('refunded');

  expect((await Payment.findById(paid.payment._id)).stripeClientSecret).toBeUndefined();
});
