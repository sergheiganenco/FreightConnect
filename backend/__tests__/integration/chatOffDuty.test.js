/** Integration: driver off-duty routing of load chat messages, and announcement alerts. */
require('../setup');
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const User = require('../../models/User');
const Channel = require('../../models/Channel');
const Message = require('../../models/Message');
const Notification = require('../../models/Notification');
const { createTestUser, createTestLoad } = require('../helpers');
const { openLoadThread, announceId } = require('../../services/loadThread');
const { runUnansweredChat } = require('../../jobs/unansweredChatMonitor');

const app = express();
app.use(express.json());
app.use('/api/chat', require('../../routes/chatRoutes'));

const tok = (u) => ({ Authorization: `Bearer ${jwt.sign({ userId: u._id, role: u.role, companyRole: u.companyRole, companyOwnerId: u.parentAccountId || u._id }, process.env.JWT_SECRET, { expiresIn: '1d' })}` });
const post = (u, url, body) => request(app).post(`/api/chat${url}`).set(tok(u)).send(body);
const duty = (u, body) => request(app).put('/api/chat/duty').set(tok(u)).send(body);
const sub = (owner, companyRole, name) => createTestUser({ role: owner.role, companyRole, parentAccountId: owner._id, name, companyName: owner.companyName });
const count = (u, type) => Notification.countDocuments({ userId: u._id, type });

async function world() {
  const shipper = await createTestUser({ role: 'shipper', name: 'Sam Shipper', companyName: 'ShipCo' });
  const shipDisp = await sub(shipper, 'dispatcher', 'Sue Shipdisp');
  const carrier = await createTestUser({ role: 'carrier', name: 'Cal Carrier', companyName: 'HaulCo' });
  const disp = await sub(carrier, 'dispatcher', 'Dee Dispatch');
  const A = await sub(carrier, 'driver', 'Ann Driver');
  const B = await sub(carrier, 'driver', 'Bob Driver');
  await User.updateOne({ _id: carrier._id }, { $set: { drivers: [
    { driverId: 'drv_a', name: 'Ann Driver', loginUserId: A._id, status: 'active' },
    { driverId: 'drv_b', name: 'Bob Driver', loginUserId: B._id, status: 'active' },
  ] } });
  const load = await createTestLoad(shipper._id, { status: 'accepted', acceptedBy: carrier._id, assignedDriverId: 'drv_a', assignedDriverName: 'Ann Driver' });
  const { channel } = await openLoadThread({ loadId: load._id, carrierId: carrier._id, shipperId: shipper._id, welcome: 'booked' });
  return { shipper, shipDisp, carrier, disp, A, B, load, id: channel.channelId };
}
const T = 'chat:driver_off_duty';

describe('off-duty routing', () => {
  test('off-duty driver: owner and dispatcher told once at once, 15-minute job stays quiet', async () => {
    const w = await world();
    expect((await duty(w.A, { offDuty: true })).status).toBe(200);
    const sent = await post(w.shipper, `/channels/${w.id}/messages`, { content: 'where is the truck?' });
    expect(sent.status).toBe(201);
    expect(await count(w.carrier, T)).toBe(1);
    expect(await count(w.disp, T)).toBe(1);
    expect(await count(w.A, T)).toBe(0);
    expect(await count(w.shipper, T)).toBe(0);
    expect((await Notification.findOne({ userId: w.carrier._id, type: T })).body).toBe('Driver is off duty. New message on load Chicago, IL → Dallas, TX.');
    expect(String((await Channel.findOne({ channelId: w.id })).unansweredAlertFor)).toBe(String(sent.body._id));

    await Message.collection.updateOne({ _id: new (require('mongoose').Types.ObjectId)(sent.body._id) }, { $set: { createdAt: new Date(Date.now() - 30 * 60000) } });
    await Channel.updateOne({ channelId: w.id }, { $set: { lastMessageAt: new Date(Date.now() - 30 * 60000) } });
    expect((await runUnansweredChat()).sent).toBe(0);
    expect(await count(w.carrier, 'chat:unanswered')).toBe(0);
  });

  test('on duty, team note, system notice, own-company message and other driver off duty: nothing', async () => {
    const w = await world();
    const none = async () => expect(await Notification.countDocuments({ type: T })).toBe(0);
    expect((await post(w.shipper, `/channels/${w.id}/messages`, { content: 'on duty?' })).status).toBe(201);
    await none();

    await duty(w.A, { offDuty: true });
    expect((await post(w.shipper, `/channels/${w.id}/messages`, { content: 'internal', teamOnly: true })).status).toBe(201);
    expect((await post(w.disp, `/channels/${w.id}/messages`, { content: 'we are on it' })).status).toBe(201);
    expect((await post(w.carrier, `/channels/${w.id}/messages`, { content: 'owner here' })).status).toBe(201);
    await require('../../services/loadThread').postThreadNotice(w.load._id, 'status notice');
    await none();

    await duty(w.A, { offDuty: false });
    await duty(w.B, { offDuty: true }); // not the assigned driver
    expect((await post(w.shipper, `/channels/${w.id}/messages`, { content: 'hello' })).status).toBe(201);
    await none();
  });

  test('only the driver login sets its own flag; strict boolean', async () => {
    const w = await world();
    expect((await duty(w.A, { offDuty: 'true' })).status).toBe(400);
    expect((await duty(w.A, {})).status).toBe(400);
    expect((await duty(w.carrier, { offDuty: true })).status).toBe(403); // owner has no one above
    expect((await duty(w.disp, { offDuty: true })).status).toBe(403);
    expect((await duty(w.A, { offDuty: true })).status).toBe(200);
    expect((await User.findById(w.A._id)).chatOffDuty).toBe(true);
    expect((await User.findById(w.B._id)).chatOffDuty).toBe(false); // nobody can set someone else's
    expect((await request(app).put('/api/chat/duty').send({ offDuty: true })).status).toBe(401);
  });
});

describe('off-duty alert limit', () => {
  test('one alert per channel until the carrier side replies', async () => {
    const w = await world();
    await duty(w.A, { offDuty: true });
    for (const c of ['one', 'two', 'three']) await post(w.shipper, `/channels/${w.id}/messages`, { content: c });
    expect(await count(w.carrier, T)).toBe(1);
    await post(w.disp, `/channels/${w.id}/messages`, { content: 'on it' });
    await post(w.shipper, `/channels/${w.id}/messages`, { content: 'four' });
    expect(await count(w.carrier, T)).toBe(2);
  });
});

describe('badge rules', () => {
  const flag = async (u, id) => (await request(app).get('/api/chat/channels').set(tok(u))).body.find((c) => c.channelId === id);
  test('shipper managers always count; an alert on our own newest message does not count', async () => {
    const w = await world();
    await post(w.shipper, `/channels/${w.id}/messages`, { content: 'hi' }); // makes the shipper company a team via shipDisp
    await post(w.A, `/channels/${w.id}/messages`, { content: 'rolling' });
    expect((await flag(w.shipDisp, w.id)).countsForBadge).toBe(true);
    expect((await flag(w.disp, w.id)).countsForBadge).toBe(false);
    const mine = await post(w.disp, `/channels/${w.id}/messages`, { content: 'we answer' });
    await Channel.updateOne({ channelId: w.id }, { $set: { unansweredAlertFor: mine.body._id } });
    expect((await flag(w.carrier, w.id)).countsForBadge).toBe(false); // newest alerted message is from my own company
    const theirs = await post(w.shipper, `/channels/${w.id}/messages`, { content: 'anyone?' });
    await Channel.updateOne({ channelId: w.id }, { $set: { unansweredAlertFor: theirs.body._id } });
    expect((await flag(w.carrier, w.id)).countsForBadge).toBe(true);
  });
});

describe('announcement edit rights', () => {
  test('a driver cannot edit or delete an announcement', async () => {
    const w = await world();
    const a = `/channels/${announceId(w.carrier._id)}/messages`;
    const m = await post(w.disp, a, { content: 'notice' });
    await User.updateOne({ _id: w.disp._id }, { $set: { companyRole: 'driver' } }); // demoted
    const demoted = await User.findById(w.disp._id);
    expect((await request(app).put(`/api/chat${a}/${m.body._id}`).set(tok(demoted)).send({ content: 'x' })).status).toBe(403);
    expect((await request(app).delete(`/api/chat${a}/${m.body._id}`).set(tok(demoted))).status).toBe(403);
  });
});

describe('announcement alerts', () => {
  test('every active member except the sender, once; not deactivated, not other companies', async () => {
    const w = await world();
    const gone = await sub(w.carrier, 'driver', 'Gone Driver');
    await User.updateOne({ _id: gone._id }, { $set: { active: false } });
    const other = await createTestUser({ role: 'carrier', name: 'Olly Other', companyName: 'OtherCo' });
    const otherDriver = await sub(other, 'driver', 'Otto Driver');

    const text = 'Yard closed Friday. ' + 'x'.repeat(200);
    expect((await post(w.disp, `/channels/${announceId(w.carrier._id)}/messages`, { content: text })).status).toBe(201);
    for (const u of [w.carrier, w.A, w.B]) expect(await count(u, 'chat:announcement')).toBe(1);
    for (const u of [w.disp, gone, other, otherDriver, w.shipper]) expect(await count(u, 'chat:announcement')).toBe(0);
    expect((await Notification.findOne({ userId: w.A._id, type: 'chat:announcement' })).body).toBe(text.substring(0, 120));
  });
});
