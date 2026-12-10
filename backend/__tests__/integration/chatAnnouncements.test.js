/** Integration: company Announcements channel (dispatch posts, everyone in the company reads) and the manager's badge rule. */
require('../setup');
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const User = require('../../models/User');
const Load = require('../../models/Load');
const Channel = require('../../models/Channel');
const Message = require('../../models/Message');
const { createTestUser, createTestLoad } = require('../helpers');
const { openLoadThread, canAccessChannel, announceId } = require('../../services/loadThread');

const app = express();
app.use(express.json());
app.use('/api/chat', require('../../routes/chatRoutes'));

const tok = (u) => ({ Authorization: `Bearer ${jwt.sign({ userId: u._id, role: u.role, companyRole: u.companyRole, companyOwnerId: u.parentAccountId || u._id }, process.env.JWT_SECRET, { expiresIn: '1d' })}` });
const get = (u, url) => request(app).get(`/api/chat${url}`).set(tok(u));
const post = (u, url, body) => request(app).post(`/api/chat${url}`).set(tok(u)).send(body);
const sub = (owner, companyRole, name) => createTestUser({ role: owner.role, companyRole, parentAccountId: owner._id, name, companyName: owner.companyName });
const list = async (u) => (await get(u, '/channels')).body;

async function world() {
  const shipper = await createTestUser({ role: 'shipper', name: 'Sam Shipper', companyName: 'ShipCo' });
  const carrier = await createTestUser({ role: 'carrier', name: 'Cal Carrier', companyName: 'HaulCo' });
  const disp = await sub(carrier, 'dispatcher', 'Dee Dispatch');
  const A = await sub(carrier, 'driver', 'Ann Driver');
  await User.updateOne({ _id: carrier._id }, { $set: { drivers: [{ driverId: 'drv_a', name: 'Ann Driver', loginUserId: A._id, status: 'active' }] } });
  const other = await createTestUser({ role: 'carrier', name: 'Olly Other', companyName: 'OtherCo' });
  const otherDriver = await sub(other, 'driver', 'Otto Driver');
  const admin = await createTestUser({ role: 'admin', name: 'Ada Admin' });
  const id = announceId(carrier._id);
  return { shipper, carrier, disp, A, other, otherDriver, admin, id };
}

describe('announcements', () => {
  test('members see it, drivers read only, dispatch posts, outsiders and admin are refused everywhere', async () => {
    const w = await world();
    for (const u of [w.carrier, w.disp, w.A]) expect((await list(u)).map((c) => c.channelId)).toContain(w.id);
    expect((await Channel.find({ channelType: 'announcement' })).length).toBe(1);

    expect((await post(w.A, `/channels/${w.id}/messages`, { content: 'driver says hi' })).status).toBe(403);
    expect((await post(w.disp, `/channels/${w.id}/messages`, { content: 'Yard closed Friday' })).status).toBe(201);
    expect((await post(w.carrier, `/channels/${w.id}/messages`, { content: 'Owner note' })).status).toBe(201);
    expect((await post(w.disp, `/channels/${w.id}/messages`, { content: 'x', teamOnly: true })).status).toBe(400);

    const seen = await get(w.A, `/channels/${w.id}/messages`);
    expect(seen.status).toBe(200);
    expect(seen.body.map((m) => m.content)).toEqual(['Yard closed Friday', 'Owner note']);
    expect((await list(w.A)).find((c) => c.channelId === w.id)).toMatchObject({ unreadCount: 2, countsForBadge: true });
    expect((await post(w.A, `/channels/${w.id}/read`, {})).status).toBe(200);
    expect((await list(w.A)).find((c) => c.channelId === w.id).unreadCount).toBe(0);

    // a dispatcher cannot edit or delete someone else's announcement
    const ownerMsg = seen.body[1];
    const put = (u) => request(app).put(`/api/chat/channels/${w.id}/messages/${ownerMsg._id}`).set(tok(u)).send({ content: 'hijack' });
    const del = (u) => request(app).delete(`/api/chat/channels/${w.id}/messages/${ownerMsg._id}`).set(tok(u));
    expect((await put(w.disp)).status).toBe(403);
    expect((await del(w.disp)).status).toBe(403);
    expect((await put(w.A)).status).toBe(403);

    // another company and admin: refused on every route, never listed
    const ch = (await Channel.findOne({ channelId: w.id }).lean());
    for (const u of [w.other, w.otherDriver, w.admin, w.shipper]) {
      expect((await list(u)).map((c) => c.channelId)).not.toContain(w.id);
      expect(await canAccessChannel(ch, { userId: u._id })).toBe(false);
      for (const r of [get(u, `/channels/${w.id}`), get(u, `/channels/${w.id}/messages`),
        post(u, `/channels/${w.id}/messages`, { content: 'intrude' }), post(u, `/channels/${w.id}/read`, {}), post(u, `/channels/${w.id}/mute`, {}), put(u), del(u)]) {
        expect([403, 404]).toContain((await r).status);
      }
    }
    expect(await Message.countDocuments({ channelId: w.id })).toBe(2);
  });

  test('a driver added tomorrow sees it; a deactivated member loses it', async () => {
    const w = await world();
    await post(w.disp, `/channels/${w.id}/messages`, { content: 'Welcome all' });
    const late = await sub(w.carrier, 'driver', 'Late Driver');
    expect((await list(late)).map((c) => c.channelId)).toContain(w.id);
    expect((await get(late, `/channels/${w.id}/messages`)).body.map((m) => m.content)).toEqual(['Welcome all']);

    await User.updateOne({ _id: late._id }, { $set: { active: false } });
    const ch = await Channel.findOne({ channelId: w.id }).lean();
    expect(await canAccessChannel(ch, { userId: late._id })).toBe(false);
    expect((await get(late, `/channels/${w.id}/messages`)).status).toBe(403);
    await User.updateOne({ _id: w.disp._id }, { $set: { active: false } });
    expect((await post(w.disp, `/channels/${w.id}/messages`, { content: 'still here?' })).status).toBe(403);
  });

  test('a company without a team has none; first post creates it; one channel under concurrent first use', async () => {
    const solo = await createTestUser({ role: 'carrier', name: 'Solo', companyName: 'SoloCo' });
    expect(await list(solo)).toEqual([]);
    expect(await Channel.countDocuments({ channelType: 'announcement' })).toBe(0);

    const w = await world();
    const results = await Promise.all([w.carrier, w.disp, w.A, w.carrier, w.disp, w.A].map((u) => get(u, '/channels')));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(await Channel.countDocuments({ channelId: w.id })).toBe(1);

    const w2 = await world(); // first use by posting, before any list
    expect((await post(w2.disp, `/channels/${w2.id}/messages`, { content: 'first' })).status).toBe(201);
    expect(await Channel.countDocuments({ channelId: w2.id })).toBe(1);
  });
});

describe('manager badge rule (countsForBadge)', () => {
  async function booked() {
    const w = await world();
    const load = await createTestLoad(w.shipper._id, { status: 'accepted', acceptedBy: w.carrier._id, assignedDriverId: 'drv_a', assignedDriverName: 'Ann Driver' });
    const { channel } = await openLoadThread({ loadId: load._id, carrierId: w.carrier._id, shipperId: w.shipper._id, welcome: 'booked' });
    await Message.create({ channelType: 'load_thread', channelId: channel.channelId, sender: w.shipper._id, content: 'where are you', readBy: [{ user: w.shipper._id }] });
    return { ...w, load, tid: channel.channelId };
  }
  const flag = async (u, id) => (await list(u)).find((c) => c.channelId === id);

  test('a driver-run load chat does not count for a manager; the three exceptions do; drivers and shippers unchanged', async () => {
    const w = await booked();
    // uncounted: driver assigned, manager silent, no alert (the per-chat dot still shows)
    expect(await flag(w.disp, w.tid)).toMatchObject({ countsForBadge: false, unreadCount: 2 });
    expect(await flag(w.carrier, w.tid)).toMatchObject({ countsForBadge: false });
    // unchanged for the driver and the shipper
    expect((await flag(w.A, w.tid)).countsForBadge).toBe(true);
    expect((await flag(w.shipper, w.tid)).countsForBadge).toBe(true);

    // (3) unanswered alert pending on the newest message
    const last = await Message.findOne({ channelId: w.tid, sender: w.shipper._id });
    await Channel.updateOne({ channelId: w.tid }, { $set: { unansweredAlertFor: last._id } });
    expect((await flag(w.disp, w.tid)).countsForBadge).toBe(true);
    await Message.create({ channelType: 'load_thread', channelId: w.tid, sender: w.A._id, content: 'on it', readBy: [] }); // answered: alert is stale
    expect((await flag(w.disp, w.tid)).countsForBadge).toBe(false);

    // (2) the manager posted in the thread
    expect((await post(w.disp, `/channels/${w.tid}/messages`, { content: 'I am on it' })).status).toBe(201);
    expect((await flag(w.disp, w.tid)).countsForBadge).toBe(true);
    expect((await flag(w.carrier, w.tid)).countsForBadge).toBe(false); // the owner did not post

    // (1) no driver assigned
    await Load.updateOne({ _id: w.load._id }, { $set: { assignedDriverId: null, assignedDriverName: null } });
    expect((await flag(w.carrier, w.tid)).countsForBadge).toBe(true);

    // direct chats and announcements always count; a solo owner is untouched
    await post(w.disp, `/channels/${w.id}/messages`, { content: 'hello team' });
    expect((await flag(w.carrier, w.id)).countsForBadge).toBe(true);
    const dm = await post(w.disp, '/channels', { channelType: 'direct', participantIds: [String(w.A._id)] });
    expect((await flag(w.disp, dm.body.channelId)).countsForBadge).toBe(true);
  });
});
