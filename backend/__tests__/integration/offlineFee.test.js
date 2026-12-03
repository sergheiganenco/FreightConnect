/** Integration: an admin records a fee as paid outside the platform (no payout, ever), and an overdue approved fee blocks new postings. */
process.env.STRIPE_SECRET_KEY = 'sk_test_fake';
const mockStripe = {
  paymentIntents: {
    create: jest.fn(async () => ({ id: 'pi_new', status: 'succeeded' })),
    cancel: jest.fn(async () => ({ status: 'canceled' })),
    retrieve: jest.fn(async () => ({ status: 'canceled' })),
  },
  transfers: { create: jest.fn(async () => ({ id: 'tr_1' })) },
};
jest.mock('stripe', () => () => mockStripe);
jest.mock('axios');

require('../setup');
const express = require('express');
const request = require('supertest');
const axios = require('axios');
const Load = require('../../models/Load');
const LedgerEntry = require('../../models/LedgerEntry');
const Notification = require('../../models/Notification');
const { createTestUser, generateToken, createTestLoad } = require('../helpers');
const desk = require('../../services/opsDesk');
const { settleAccessorialCharge, collectAccessorialFromShipper } = require('../../services/accessorialPayment');
const { handleWebhookEvent } = require('../../services/webhookHandler');

const mockIo = { to: () => ({ emit: () => {} }), emit: () => {} };
const app = express();
app.use(express.json());
app.use('/api/loads', require('../../routes/loadRoutes')(mockIo));

const DAY = 24 * 60 * 60 * 1000;
const ors = { data: { features: [{ geometry: { coordinates: [[-87.6, 41.8], [-96.8, 32.7]] }, properties: { segments: [{ distance: 1500000, duration: 36000 }] } }] } };
const posting = {
  title: 'New Load', origin: 'Chicago, IL', destination: 'Dallas, TX', rate: 2650, equipmentType: 'Dry Van',
  originLat: 41.8781, originLng: -87.6298, destinationLat: 32.7767, destinationLng: -96.797,
};
const bearer = (u) => ({ Authorization: `Bearer ${generateToken(u)}` });
const saved = { key: process.env.STRIPE_SECRET_KEY, collect: process.env.ENABLE_ACCESSORIAL_COLLECTION };
const restore = (k, v) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
beforeEach(() => { process.env.STRIPE_SECRET_KEY = 'sk_test_fake'; process.env.ENABLE_ACCESSORIAL_COLLECTION = 'true'; axios.get.mockResolvedValue(ors); Object.values(mockStripe.paymentIntents).forEach((f) => f.mockClear()); mockStripe.transfers.create.mockClear(); });
afterEach(() => { restore('STRIPE_SECRET_KEY', saved.key); restore('ENABLE_ACCESSORIAL_COLLECTION', saved.collect); });

async function scene(feeOverrides = {}, approvedDaysAgo = 1, loadOverrides = {}) {
  const shipper = await createTestUser({ role: 'shipper', shipperVerification: { status: 'verified', paymentMethodVerified: true } });
  const carrier = await createTestUser({ role: 'carrier' });
  const admin = await createTestUser({ role: 'admin' });
  const load = await createTestLoad(shipper._id, {
    status: 'delivered', acceptedBy: carrier._id,
    accessorialCharges: [{ type: 'lumper', amountCents: 7500, status: 'approved', approvedAt: new Date(Date.now() - approvedDaysAgo * DAY), ...feeOverrides }],
    ...loadOverrides,
  });
  const chargeId = load.accessorialCharges[0]._id;
  const url = `/api/loads/${load._id}/accessorials/${chargeId}/collected-offline`;
  const reload = async () => (await Load.findById(load._id)).accessorialCharges[0];
  return { shipper, carrier, admin, load, chargeId, reload, put: (u, b = { reference: 'Cheque 1042' }) => request(app).put(url).set(bearer(u)).send(b) };
}
const piEvent = (type, s) => ({ id: `evt_${Math.random()}`, type, data: { object: { id: 'pi_x', metadata: { type: 'accessorial_collect', loadId: String(s.load._id), chargeId: String(s.chargeId) } } } });

describe('collected outside the platform', () => {
  test('records the fields and clears the desk case without opening a payout case', async () => {
    const s = await scene();
    const env = { STRIPE_SECRET_KEY: 'sk_test_x' };
    const before = (await desk.collectCases({ env })).find((c) => /not collected from the shipper/.test(c.title));
    expect(before.collectOffline).toEqual({ loadId: s.load._id, chargeId: s.chargeId });

    expect((await s.put(s.admin, { reference: '  Cheque 1042  ' })).status).toBe(200);
    const charge = await s.reload();
    expect(charge).toMatchObject({ shipperPaymentStatus: 'collected_offline', offlineReference: 'Cheque 1042', status: 'approved' });
    expect(String(charge.offlineRecordedBy)).toBe(String(s.admin._id));
    expect(charge.offlineRecordedAt).toBeInstanceOf(Date);
    const titles = (await desk.collectCases({ env })).map((c) => c.title);
    expect(titles.filter((t) => /Approved fee not collected|Collected fee not paid/.test(t))).toEqual([]);
  });

  test('after recording, no payout and no card charge can happen, even if the status is overwritten', async () => {
    const s = await scene();
    expect((await s.put(s.admin)).status).toBe(200);

    expect(await settleAccessorialCharge(s.load._id, s.chargeId)).toMatchObject({ ok: false, code: 'collected_offline' });
    expect(await collectAccessorialFromShipper(s.load._id, s.chargeId)).toMatchObject({ ok: false, code: 'collected_offline' });
    // A stale save puts the status back to 'collected': the durable marker still refuses.
    await Load.updateOne({ _id: s.load._id }, { $set: { 'accessorialCharges.0.shipperPaymentStatus': 'collected' } });
    expect(await settleAccessorialCharge(s.load._id, s.chargeId)).toMatchObject({ ok: false, code: 'collected_offline' });
    expect(await LedgerEntry.countDocuments({})).toBe(0);
    expect(mockStripe.transfers.create).not.toHaveBeenCalled();
    expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled();
    expect((await s.reload()).status).toBe('approved'); // never marked paid
  });

  test('a late card success or failure on an offline charge changes nothing; the success alerts the admins', async () => {
    const s = await scene();
    expect((await s.put(s.admin)).status).toBe(200);
    jest.spyOn(console, 'error').mockImplementation(() => {});

    await handleWebhookEvent(piEvent('payment_intent.succeeded', s));
    let charge = await s.reload();
    expect(charge.shipperPaymentStatus).toBe('collected_offline');
    expect(charge.status).toBe('approved');
    expect(await LedgerEntry.countDocuments({})).toBe(0);
    expect(mockStripe.transfers.create).not.toHaveBeenCalled();
    const alert = await Notification.findOne({ userId: s.admin._id, type: 'accessorial_double_payment' });
    expect(alert.body).toMatch(/both outside the platform and by card.*refunding/);

    await handleWebhookEvent(piEvent('payment_intent.payment_failed', s));
    expect((await s.reload()).shipperPaymentStatus).toBe('collected_offline');
    console.error.mockRestore();
  });

  test('refusals: non-admin 403, bad reference 400, in-progress card payment 409, repeat 409, collected 409, unverified 409', async () => {
    const s = await scene();
    expect((await s.put(s.shipper)).status).toBe(403);
    expect((await s.put(s.admin, {})).status).toBe(400);
    expect((await s.put(s.admin, { reference: 'ab' })).status).toBe(400);
    expect((await s.put(s.admin, { reference: 'x'.repeat(201) })).status).toBe(400);
    expect((await s.put(s.admin)).status).toBe(200);
    expect((await s.put(s.admin)).status).toBe(409);

    const progress = await scene({ shipperPaymentStatus: 'requires_action' });
    const res = await progress.put(progress.admin);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/in progress/);
    expect((await progress.reload()).shipperPaymentStatus).toBe('requires_action');

    const paid = await scene({ shipperPaymentStatus: 'collected' });
    expect((await paid.put(paid.admin)).status).toBe(409);
    const held = await scene({ source: 'system_detention', locationVerified: false });
    expect((await held.put(held.admin)).status).toBe(409);
  });

  test('a failed card attempt is cancelled at Stripe first; if it cannot be cancelled nothing is recorded', async () => {
    const s = await scene({ shipperPaymentStatus: 'failed', shipperPaymentIntentId: 'pi_old' });
    expect((await s.put(s.admin)).status).toBe(200);
    expect(mockStripe.paymentIntents.cancel).toHaveBeenCalledWith('pi_old');

    const t = await scene({ shipperPaymentStatus: 'failed', shipperPaymentIntentId: 'pi_paid' });
    mockStripe.paymentIntents.cancel.mockRejectedValueOnce(new Error('already succeeded'));
    mockStripe.paymentIntents.retrieve.mockResolvedValueOnce({ status: 'succeeded' });
    expect((await t.put(t.admin)).status).toBe(409);
    expect((await t.reload()).shipperPaymentStatus).toBe('failed');
  });
});

describe('overdue approved fee blocks new loads', () => {
  const post = (u) => request(app).post('/api/loads').set(bearer(u)).send(posting);

  test('blocked with 402 once the fee is over 7 days old and card collection is on', async () => {
    const { shipper } = await scene({}, 8);
    const res = await post(shipper);
    expect(res.status).toBe(402);
    expect(res.body.error).toMatch(/more than 7 days overdue.*Update your card or contact support/);
  });

  test('not blocked: fee under 7 days, payments off, collection off, cancelled load', async () => {
    const young = await scene({}, 6);
    expect((await post(young.shipper)).status).toBe(201);

    const old = await scene({}, 30);
    delete process.env.ENABLE_ACCESSORIAL_COLLECTION;
    expect((await post(old.shipper)).status).toBe(201);
    process.env.ENABLE_ACCESSORIAL_COLLECTION = 'true';
    delete process.env.STRIPE_SECRET_KEY;
    expect((await post(old.shipper)).status).toBe(201);

    const cancelled = await scene({}, 30, { status: 'cancelled' });
    expect((await post(cancelled.shipper)).status).toBe(201);
  });

  test('not blocked once recorded as collected outside the platform', async () => {
    const s = await scene({}, 8);
    expect((await post(s.shipper)).status).toBe(402);
    expect((await s.put(s.admin, { reference: 'Wire 77881' })).status).toBe(200);
    expect((await post(s.shipper)).status).toBe(201);
  });
});
