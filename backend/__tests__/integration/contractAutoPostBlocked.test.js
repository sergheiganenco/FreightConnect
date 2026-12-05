/**
 * Contract auto-post: a blocked shipper is told once a day; an unblocked one just gets the load.
 */
require('../setup');
const dayjs = require('dayjs');
const Contract = require('../../models/Contract');
const Load = require('../../models/Load');
const Notification = require('../../models/Notification');
const { createTestUser, createTestLoad } = require('../helpers');
const { runAutoPost } = require('../../jobs/contractAutoPost');

// Pin only Date (the job's window check reads the clock); timers stay real so the DB driver works.
const NOW = new Date('2026-12-02T12:00:00Z');
beforeEach(() => jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'hrtime', 'performance'] }));
afterEach(() => jest.useRealTimers());

async function makeContract(shipper, loadTemplate = { title: 'Weekly Dallas run' }) {
  const now = dayjs(NOW).utc();
  return Contract.create({
    contractNumber: `CT-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    title: 'Lane contract',
    shipper: shipper._id,
    status: 'active',
    lane: {
      origin: { name: 'Dallas DC', city: 'Dallas', state: 'TX', latitude: 32.78, longitude: -96.8 },
      destination: { name: 'Austin DC', city: 'Austin', state: 'TX', latitude: 30.27, longitude: -97.74 },
    },
    equipmentType: 'Dry Van',
    pricing: { rateType: 'flat', rateCents: 90000 },
    volume: { frequency: 'weekly', loadsPerPeriod: 2 },
    terms: { startDate: new Date(Date.now() - 86400000), endDate: new Date(Date.now() + 90 * 86400000) },
    autoPost: {
      enabled: true,
      schedule: { daysOfWeek: [now.day()], postTime: now.format('HH:mm'), timezone: 'UTC' },
      loadTemplate,
    },
  });
}

const skipped = (shipper) => Notification.countDocuments({ userId: shipper._id, type: 'contract:autopost_skipped' });

describe('contractAutoPost blocked shipper', () => {
  test('blocked: no load, one notification, still one after a second run', async () => {
    const shipper = await createTestUser({ role: 'shipper', shipperVerification: { status: 'suspended' } });
    const contract = await makeContract(shipper);

    await runAutoPost();
    expect(await Load.countDocuments({ contractId: contract._id })).toBe(0);
    expect(await skipped(shipper)).toBe(1);
    const n = await Notification.findOne({ userId: shipper._id, type: 'contract:autopost_skipped' });
    expect(n.title).toBe('Contract load not posted');
    expect(n.body).toContain('Weekly Dallas run');
    expect(n.body).toContain('suspended');

    await runAutoPost();
    expect(await skipped(shipper)).toBe(1);

    // After 24 h the reminder is allowed again.
    await Notification.collection.updateOne({ _id: n._id }, { $set: { createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000) } });
    await runAutoPost();
    expect(await skipped(shipper)).toBe(2);
  });

  test('overdue fee (402): one notification with the overdue text', async () => {
    const saved = { key: process.env.STRIPE_SECRET_KEY, collect: process.env.ENABLE_ACCESSORIAL_COLLECTION };
    process.env.STRIPE_SECRET_KEY = 'sk_test_fake';
    process.env.ENABLE_ACCESSORIAL_COLLECTION = 'true';
    try {
      const shipper = await createTestUser({ role: 'shipper' });
      await createTestLoad(shipper._id, { status: 'delivered', accessorialCharges: [{ type: 'lumper', amountCents: 7500, status: 'approved', approvedAt: new Date(Date.now() - 10 * 86400000) }] });
      const contract = await makeContract(shipper);
      await runAutoPost();
      expect(await Load.countDocuments({ contractId: contract._id })).toBe(0);
      expect(await skipped(shipper)).toBe(1);
      const n = await Notification.findOne({ userId: shipper._id, type: 'contract:autopost_skipped' });
      expect(n.body).toContain('overdue');
    } finally {
      [['STRIPE_SECRET_KEY', saved.key], ['ENABLE_ACCESSORIAL_COLLECTION', saved.collect]].forEach(([k, v]) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; });
    }
  });

  test('other 4xx: fixed text, raw error not shown', async () => {
    const shipper = await createTestUser({ role: 'shipper' });
    // A template whose pickup window ends before it starts is rejected with a 400 by createPostedLoad.
    const contract = await makeContract(shipper, { title: 'Bad window', pickupTimeWindowStart: '18:00', pickupTimeWindowEnd: '08:00' });
    await runAutoPost();
    expect(await Load.countDocuments({ contractId: contract._id })).toBe(0);
    expect(await skipped(shipper)).toBe(1);
    const n = await Notification.findOne({ userId: shipper._id, type: 'contract:autopost_skipped' });
    expect(n.body).toBe('Your contract load "Bad window" was not posted automatically: its load details could not be used. Open the contract and check them.');
  });

  test('unblocked: load created, no skip notification', async () => {
    const shipper = await createTestUser({ role: 'shipper' });
    const contract = await makeContract(shipper);

    await runAutoPost();
    expect(await Load.countDocuments({ contractId: contract._id })).toBe(1);
    expect(await skipped(shipper)).toBe(0);
  });
});
