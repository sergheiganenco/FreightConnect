/** Integration: team-only notes in load chats never reach the other company, by any path. */
require('../setup');
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const User = require('../../models/User');
const Load = require('../../models/Load');
const Channel = require('../../models/Channel');
const Message = require('../../models/Message');
const Notification = require('../../models/Notification');
const { createTestUser, createTestLoad } = require('../helpers');
const { openLoadThread } = require('../../services/loadThread');
const { setIO } = require('../../utils/socket');
const { runUnansweredChat } = require('../../jobs/unansweredChatMonitor');
const { buildAdminLoadRecord } = require('../../services/adminLoadRecord');

const app = express();
app.use(express.json());
app.use('/api/chat', require('../../routes/chatRoutes'));

const tok = (u) => ({ Authorization: `Bearer ${jwt.sign({ userId: u._id, role: u.role, companyRole: u.companyRole, companyOwnerId: u.parentAccountId || u._id }, process.env.JWT_SECRET, { expiresIn: '1d' })}` });
const get = (u, url) => request(app).get(`/api/chat${url}`).set(tok(u));
const post = (u, url, body) => request(app).post(`/api/chat${url}`).set(tok(u)).send(body);

async function world() {
  const shipper = await createTestUser({ role: 'shipper', name: 'Sam Shipper', companyName: 'ShipCo' });
  const carrier = await createTestUser({ role: 'carrier', name: 'Cal Carrier', companyName: 'HaulCo' });
  const disp = await createTestUser({ role: 'carrier', companyRole: 'dispatcher', parentAccountId: carrier._id, name: 'Dee Dispatch', companyName: 'HaulCo' });
  const other = await createTestUser({ role: 'carrier', name: 'Olly Outsider', companyName: 'Other' });
  const load = await createTestLoad(shipper._id, { status: 'accepted', acceptedBy: carrier._id });
  const { channel } = await openLoadThread({ loadId: load._id, carrierId: carrier._id, shipperId: shipper._id, welcome: 'booked' });
  const emits = [];
  setIO({ to: (room) => ({ emit: (event, payload) => emits.push({ room, event, payload }) }), in: () => ({ socketsLeave: () => {} }) });
  const id = channel.channelId;
  const note = async (text = 'secret plan') => (await post(disp, `/channels/${id}/messages`, { content: text, teamOnly: true })).body;
  return { shipper, carrier, disp, other, load, id, emits, note };
}
const rooms = (emits, ev) => emits.filter((e) => e.event === ev).map((e) => e.room);

describe('team notes', () => {
  test('sender company sees the note; teamOnlyFor is set from the token, not the body', async () => {
    const w = await world();
    const sent = await post(w.disp, `/channels/${w.id}/messages`, { content: 'hi team', teamOnly: true, teamOnlyFor: w.shipper._id });
    expect(sent.status).toBe(201);
    expect(String(sent.body.teamOnlyFor)).toBe(String(w.carrier._id));
    expect((await get(w.carrier, `/channels/${w.id}/messages`)).body.map((m) => m.content)).toContain('hi team');
    expect((await post(w.disp, `/channels/${w.id}/messages`, { content: 'x', teamOnly: 'yes' })).status).toBe(400);
  });

  test('leak 1: the other company gets no note and no placeholder from GET messages', async () => {
    const w = await world();
    const n = await w.note();
    const list = (await get(w.shipper, `/channels/${w.id}/messages`)).body;
    expect(list.map((m) => m._id)).not.toContain(n._id);
    expect(JSON.stringify(list)).not.toMatch(/secret plan/);
    expect(list).toHaveLength(1); // only the welcome notice
    expect((await get(w.other, `/channels/${w.id}/messages`)).status).toBe(403);
  });

  test('leak 2: socket emit goes only to same-company personal rooms, never the shared room', async () => {
    const w = await world();
    await w.note();
    expect(rooms(w.emits, 'newMessage').sort()).toEqual([`user_${w.carrier._id}`, `user_${w.disp._id}`].sort());
    expect(rooms(w.emits, 'newMessage')).not.toContain(w.id);
    expect(rooms(w.emits, 'newMessage')).not.toContain(`user_${w.shipper._id}`);
  });

  test('team emit reaches the assigned driver login of the company only while that driver is active', async () => {
    const w = await world();
    const drv = await createTestUser({ role: 'carrier', companyRole: 'driver', parentAccountId: w.carrier._id, name: 'Ann Driver' });
    await User.updateOne({ _id: w.carrier._id }, { $set: { drivers: [{ driverId: 'drv_a', name: 'Ann Driver', loginUserId: drv._id, status: 'active' }] } });
    await Load.updateOne({ _id: w.load._id }, { $set: { assignedDriverId: 'drv_a' } });
    await w.note();
    expect(rooms(w.emits, 'newMessage')).toContain(`user_${drv._id}`);
    w.emits.length = 0;
    await User.updateOne({ _id: drv._id }, { $set: { active: false } });
    await w.note('again');
    expect(rooms(w.emits, 'newMessage')).not.toContain(`user_${drv._id}`);
  });

  test('leak 3: preview, lastMessageAt and unread of the other side do not change', async () => {
    const w = await world();
    const before = await Channel.findOne({ channelId: w.id }).lean();
    await w.note();
    const after = await Channel.findOne({ channelId: w.id }).lean();
    expect(after.lastMessagePreview).toBe(before.lastMessagePreview);
    expect(String(after.lastMessageAt)).toBe(String(before.lastMessageAt));
    const item = (await get(w.shipper, '/channels')).body.find((c) => c.channelId === w.id);
    expect(item.unreadCount).toBe(1); // the welcome only
    expect(item.lastMessageSender).toBeNull();
    // editing the note must not rebuild the shared preview from it either
    const n = await w.note('second');
    await request(app).put(`/api/chat/channels/${w.id}/messages/${n._id}`).set(tok(w.disp)).send({ content: 'edited secret' });
    expect((await Channel.findOne({ channelId: w.id }).lean()).lastMessagePreview).not.toMatch(/secret|second/);
    // mark-read by the shipper does not touch the note
    await post(w.shipper, `/channels/${w.id}/read`, {});
    expect((await Message.findById(n._id).lean()).readBy.map((r) => String(r.user))).not.toContain(String(w.shipper._id));
  });

  test('leak 4: no notification to the other company and the unanswered job ignores a team note', async () => {
    const w = await world();
    const n = await w.note();
    await Message.collection.updateOne({ _id: require('mongoose').Types.ObjectId.createFromHexString(String(n._id)) }, { $set: { createdAt: new Date(Date.now() - 30 * 60000) } });
    await Channel.updateOne({ channelId: w.id }, { $set: { lastMessageAt: new Date(Date.now() - 30 * 60000) } });
    expect((await runUnansweredChat()).sent).toBe(0);
    expect(await Notification.countDocuments({ userId: w.shipper._id })).toBe(0);
  });

  test('leak 5: edit, delete and read of a note by the other company are 404 and change nothing', async () => {
    const w = await world();
    const n = await w.note();
    const url = `/api/chat/channels/${w.id}/messages/${n._id}`;
    expect((await request(app).put(url).set(tok(w.shipper)).send({ content: 'hijack' })).status).toBe(404);
    expect((await request(app).delete(url).set(tok(w.shipper))).status).toBe(404);
    expect((await get(w.shipper, `/channels/${w.id}/messages?before=${new Date(Date.now() + 1000).toISOString()}`)).body.map((m) => m._id)).not.toContain(n._id);
    expect(await Message.findOne({ _id: n._id, content: 'secret plan', deleted: false })).toBeTruthy();
    // same company can edit and delete it; the emit stays inside the company
    w.emits.length = 0;
    expect((await request(app).put(url).set(tok(w.disp)).send({ content: 'revised' })).status).toBe(200);
    expect((await request(app).delete(url).set(tok(w.disp))).status).toBe(200);
    for (const e of w.emits) expect(e.room).not.toBe(w.id), expect(e.room).not.toBe(`user_${w.shipper._id}`);
  });

  test('not allowed in direct or Support chats; admin record labels the note', async () => {
    const w = await world();
    const admin = await createTestUser({ role: 'admin', name: 'Ada Admin' });
    const dm = await post(w.disp, '/channels', { channelType: 'direct', participantIds: [String(admin._id)] });
    expect((await post(w.disp, `/channels/${dm.body.channelId}/messages`, { content: 'x', teamOnly: true })).status).toBe(400);
    await w.note();
    const rec = await buildAdminLoadRecord(w.load._id);
    expect(rec.messages.find((m) => m.text === 'secret plan')).toMatchObject({ teamOnly: true });
    expect(rec.messages.find((m) => m.text === 'booked').teamOnly).toBe(false);
  });
});
