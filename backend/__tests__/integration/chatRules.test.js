/** Integration: chat round 1 — who sees which chat (R1), direct chats (R2), contacts (R3), edit safety (R4), unanswered alert (R5). */
require('../setup');
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const User = require('../../models/User');
const Load = require('../../models/Load');
const Channel = require('../../models/Channel');
const Message = require('../../models/Message');
const Notification = require('../../models/Notification');
const { createTestUser, createTestLoad } = require('../helpers');
const { openLoadThread, canAccessChannel } = require('../../services/loadThread');
const { runUnansweredChat } = require('../../jobs/unansweredChatMonitor');
const { buildAdminLoadRecord } = require('../../services/adminLoadRecord');

const app = express();
app.use(express.json());
app.use('/api/chat', require('../../routes/chatRoutes'));
app.use('/api/users', require('../../routes/userRoutes'));
app.use('/api/drivers', require('../../routes/driverRoutes'));
app.use('/api/loads', require('../../routes/loadRoutes')({ to: () => ({ emit: () => {} }), in: () => ({ socketsLeave: () => {} }), emit: () => {} }));

const tok = (u) => ({ Authorization: `Bearer ${jwt.sign({ userId: u._id, role: u.role, companyRole: u.companyRole, companyOwnerId: u.parentAccountId || u._id }, process.env.JWT_SECRET, { expiresIn: '1d' })}` });
const get = (u, url) => request(app).get(`/api/chat${url}`).set(tok(u));
const post = (u, url, body) => request(app).post(`/api/chat${url}`).set(tok(u)).send(body);
const sub = (owner, companyRole, name) => createTestUser({ role: owner.role, companyRole, parentAccountId: owner._id, name, companyName: owner.companyName });

// shipper company (owner + dispatcher), carrier company (owner, dispatcher, drivers A and B), one booked load assigned to A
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
  const outsider = await createTestUser({ role: 'carrier', name: 'Olly Outsider', companyName: 'Other' });
  return { shipper, shipDisp, carrier, disp, A, B, load, channel, outsider };
}

describe('R1 load chat access', () => {
  test('dispatcher lists and posts without having joined; drivers only on their assigned load; outsider nothing', async () => {
    const w = await world();
    const id = w.channel.channelId;

    for (const u of [w.disp, w.shipDisp]) {
      const list = await get(u, '/channels');
      expect(list.body.map((c) => c.channelId)).toContain(id);
    }
    const item = (await get(w.disp, '/channels')).body.find((c) => c.channelId === id);
    expect(item.loadId).toMatchObject({ origin: 'Chicago, IL', destination: 'Dallas, TX', status: 'accepted', assignedDriverName: 'Ann Driver' });
    expect(item.unreadCount).toBe(1); // the welcome message
    expect((await post(w.disp, `/channels/${id}/messages`, { content: 'hello from dispatch' })).status).toBe(201);
    const after = await Channel.findOne({ channelId: id }).lean();
    expect(after.participants.some((p) => String(p.user) === String(w.disp._id) && p.role === 'carrier')).toBe(true);
    expect((await get(w.shipper, '/channels')).body.find((c) => c.channelId === id).lastMessageSender.name).toBe('Dee Dispatch');

    // driver A sees it, driver B does not (list, read, post)
    expect((await get(w.A, '/channels')).body.map((c) => c.channelId)).toContain(id);
    expect((await get(w.A, `/channels/${id}/messages`)).status).toBe(200);
    expect((await get(w.B, '/channels')).body.map((c) => c.channelId)).not.toContain(id);
    expect([403, 404]).toContain((await get(w.B, `/channels/${id}`)).status);
    expect((await get(w.B, `/channels/${id}/messages`)).status).toBe(403);
    expect((await post(w.B, `/channels/${id}/messages`, { content: 'x' })).status).toBe(403);

    // reassigned to B: A loses it, B has it
    await Load.updateOne({ _id: w.load._id }, { $set: { assignedDriverId: 'drv_b' } });
    expect((await get(w.A, '/channels')).body.map((c) => c.channelId)).not.toContain(id);
    expect((await post(w.A, `/channels/${id}/messages`, { content: 'x' })).status).toBe(403);
    expect((await get(w.B, '/channels')).body.map((c) => c.channelId)).toContain(id);
    expect((await post(w.B, `/channels/${id}/messages`, { content: 'mine now' })).status).toBe(201);

    // a driver removed from the company loses it too
    await User.updateOne({ _id: w.B._id }, { $set: { active: false } });
    expect(await canAccessChannel(after, { userId: w.B._id })).toBe(false);

    expect((await get(w.outsider, '/channels')).body).toEqual([]);
    expect((await get(w.outsider, `/channels/${id}/messages`)).status).toBe(403);
  });
});

describe('R2 direct chats', () => {
  test('rules, real roles, duplicates, privacy', async () => {
    const w = await world();
    const admin = await createTestUser({ role: 'admin', name: 'Ada Admin' });
    const open = (u, other) => post(u, '/channels', { channelType: 'direct', participantIds: [String(other._id)] });

    const same = await open(w.disp, w.A);
    expect(same.status).toBe(201);
    expect(same.body.participants.map((p) => p.role).sort()).toEqual(['carrier', 'carrier']);
    expect((await open(w.A, w.disp)).body._id).toBe(same.body._id); // duplicate: same channel, either side

    expect((await open(w.disp, w.shipper)).status).toBe(403);
    const toAdmin = await open(w.B, admin);
    expect(toAdmin.status).toBe(201);
    expect(toAdmin.body.participants.map((p) => p.role).sort()).toEqual(['admin', 'carrier']);
    expect((await open(admin, w.shipper)).status).toBe(201);

    expect((await open(w.disp, { _id: new mongoose.Types.ObjectId() })).status).toBe(404);
    expect((await open(w.disp, w.disp)).status).toBe(400);
    expect((await post(w.disp, '/channels', { channelType: 'direct', participantIds: ['nope'] })).status).toBe(400);
    expect((await post(w.disp, '/channels', { channelType: 'direct', participantIds: 'x' })).status).toBe(400);
    expect((await post(w.disp, '/channels', { channelType: 'direct', participantIds: [{ $ne: 1 }] })).status).toBe(400);

    // the owner is not a participant of two drivers' chat, so it stays private
    const dm = await open(w.A, w.B);
    expect(dm.status).toBe(201);
    expect((await get(w.carrier, `/channels/${dm.body.channelId}/messages`)).status).toBe(403);
    expect((await get(w.carrier, '/channels')).body.map((c) => c.channelId)).not.toContain(dm.body.channelId);
  });
});

describe('R3 contacts', () => {
  test('non-admin sees own team + support only, no email/phone; q is escaped; admin needs q', async () => {
    const w = await world();
    const admin = await createTestUser({ role: 'admin', name: 'Ada Admin' });
    const r = await get(w.disp, '/contacts');
    expect(r.status).toBe(200);
    const names = r.body.map((c) => c.name).sort();
    expect(names).toEqual(['Ann Driver', 'Bob Driver', 'Cal Carrier', 'FreightConnect Support']);
    expect(r.body.find((c) => c.support).id).toBe(String(admin._id));
    expect(JSON.stringify(r.body)).not.toMatch(/email|phone|@example/);

    expect((await get(w.disp, '/contacts?q=ann')).body.filter((c) => !c.support).map((c) => c.name)).toEqual(['Ann Driver']);
    for (const q of ['.*', '(', '[', '\\']) {
      const x = await get(w.disp, `/contacts?q=${encodeURIComponent(q)}`);
      expect(x.status).toBe(200);
      expect(x.body.filter((c) => !c.support)).toEqual([]);
    }
    expect((await get(w.disp, `/contacts?q=${'a'.repeat(61)}`)).status).toBe(400);

    expect((await get(admin, '/contacts')).status).toBe(400);
    expect((await get(admin, '/contacts?q=a')).status).toBe(400);
    const found = await get(admin, '/contacts?q=haulco');
    expect(found.body.map((c) => c.name)).toContain('Dee Dispatch');
    expect(JSON.stringify(found.body)).not.toMatch(/email|phone/);
  });
});

describe('R4 edit and delete safety', () => {
  test('history kept for admin only; only the sender, only via the right channel', async () => {
    const w = await world();
    const id = w.channel.channelId;
    const sent = (await post(w.disp, `/channels/${id}/messages`, { content: 'first text' })).body;
    const put = (u, ch, mid, content) => request(app).put(`/api/chat/channels/${ch}/messages/${mid}`).set(tok(u)).send({ content });

    const edited = await put(w.disp, id, sent._id, 'second text');
    expect(edited.status).toBe(200);
    expect(edited.body.content).toBe('second text');
    expect(edited.body.editHistory).toBeUndefined();
    expect((await Message.findById(sent._id).select('+editHistory').lean()).editHistory.map((h) => h.body)).toEqual(['first text']);
    expect(JSON.stringify((await get(w.disp, `/channels/${id}/messages`)).body)).not.toMatch(/editHistory|first text/);

    const rec = await buildAdminLoadRecord(w.load._id);
    const m = rec.messages.find((x) => x.text === 'second text');
    expect(m.editHistory[0].text).toBe('first text');
    expect(m.editedAt).toBeTruthy();

    expect((await put(w.shipper, id, sent._id, 'hijack')).status).toBe(403);   // not the sender
    expect((await put(w.disp, 'load_000000000000000000000000', sent._id, 'x')).status).toBe(404); // wrong channel
    const dm = await post(w.disp, '/channels', { channelType: 'direct', participantIds: [String(w.A._id)] });
    expect((await put(w.disp, dm.body.channelId, sent._id, 'x')).status).toBe(404); // message of another channel
    expect((await put(w.disp, id, 'bad', 'x')).status).toBe(400);
    const del = (u, ch, mid) => request(app).delete(`/api/chat/channels/${ch}/messages/${mid}`).set(tok(u));
    expect((await del(w.shipper, id, sent._id)).status).toBe(403);
    expect((await del(w.disp, dm.body.channelId, sent._id)).status).toBe(404);
    expect((await del(w.disp, id, sent._id)).status).toBe(200);
  });
});

describe('R4 deleted and edited text', () => {
  test('non-admins never get the original anywhere; the admin record keeps it', async () => {
    const w = await world();
    const id = w.channel.channelId;
    const secret = (await post(w.disp, `/channels/${id}/messages`, { content: 'secret gate code 4411' })).body;
    const sentPreview = async () => (await Channel.findOne({ channelId: id }).lean()).lastMessagePreview;
    expect(await sentPreview()).toBe('secret gate code 4411');

    await request(app).put(`/api/chat/channels/${id}/messages/${secret._id}`).set(tok(w.disp)).send({ content: 'fixed text' });
    expect(await sentPreview()).toBe('fixed text');

    const del = await request(app).delete(`/api/chat/channels/${id}/messages/${secret._id}`).set(tok(w.disp));
    expect(del.status).toBe(200);
    expect(await sentPreview()).not.toMatch(/fixed text|4411/);

    for (const u of [w.disp, w.shipper, w.A]) {
      const seen = JSON.stringify([(await get(u, `/channels/${id}/messages`)).body, (await get(u, '/channels')).body, (await get(u, `/channels/${id}`)).body]);
      expect(seen).not.toMatch(/4411|fixed text|editHistory/);
    }
    // after a reload the deleted message is still there, as a bare placeholder
    const ph = (await get(w.shipper, `/channels/${id}/messages`)).body.find((x) => x._id === secret._id);
    expect(ph.deleted).toBe(true);
    expect(ph.content).toBe('[Message deleted]');
    expect(Object.keys(ph).sort()).toEqual(['_id', 'channelId', 'channelType', 'createdAt', 'deleted', 'deletedAt', 'content', 'messageType', 'sender', 'updatedAt'].sort());
    expect((await get(w.shipper, '/channels')).body.find((c) => c.channelId === id).unreadCount).toBe(1); // only the welcome notice
    const m = (await buildAdminLoadRecord(w.load._id)).messages.find((x) => x.deleted);
    expect(m.editHistory.map((h) => h.text)).toEqual(['secret gate code 4411', 'fixed text']);
  });
});

describe('R5 unanswered alert', () => {
  test('once per message, to the other side owner and dispatchers, never when answered', async () => {
    const w = await world();
    const id = w.channel.channelId;
    const old = (m) => Message.collection.updateOne({ _id: m._id }, { $set: { createdAt: new Date(Date.now() - 30 * 60000) } }); // createdAt is immutable through the model
    const said = async (u, content) => { const m = await Message.create({ channelType: 'load_thread', channelId: id, sender: u._id, content, readBy: [] }); await old(m); return m; };
    const mark = () => Channel.updateOne({ channelId: id }, { $set: { lastMessageAt: new Date(Date.now() - 30 * 60000) } });
    const count = (u) => Notification.countDocuments({ userId: u._id, type: 'chat:unanswered' });

    // too fresh: nothing
    await Message.create({ channelType: 'load_thread', channelId: id, sender: w.shipDisp._id, content: 'just now', readBy: [] });
    await Channel.updateOne({ channelId: id }, { $set: { lastMessageAt: new Date() } });
    expect((await runUnansweredChat()).sent).toBe(0);
    await Message.deleteMany({ content: 'just now' });

    await said(w.shipDisp, 'where is the truck?'); await mark();
    expect((await runUnansweredChat()).sent).toBe(2); // carrier owner + dispatcher, not the drivers
    expect(await count(w.carrier)).toBe(1);
    expect(await count(w.disp)).toBe(1);
    expect(await count(w.A)).toBe(0);
    expect(await count(w.shipper)).toBe(0);
    expect((await Notification.findOne({ userId: w.carrier._id, type: 'chat:unanswered' })).body).toBe('ShipCo is waiting for a reply on Chicago, IL → Dallas, TX');
    expect((await runUnansweredChat()).sent).toBe(0); // not repeated

    // a reply exists (the latest message is the carrier's, still fresh): nothing to alert
    await Message.create({ channelType: 'load_thread', channelId: id, sender: w.disp._id, content: 'on our way', readBy: [] });
    await mark();
    expect((await runUnansweredChat()).sent).toBe(0);
    expect(await count(w.shipper)).toBe(0);

    // once that reply sits unanswered it alerts the shipper side; a system message after it neither answers nor counts
    await Message.collection.updateOne({ content: 'on our way' }, { $set: { createdAt: new Date(Date.now() - 30 * 60000) } });
    await Message.create({ channelType: 'load_thread', channelId: id, sender: null, content: 'system note', messageType: 'system', readBy: [] });
    expect((await runUnansweredChat()).sent).toBe(2);
    expect(await count(w.shipper)).toBe(1);
    expect(await count(w.shipDisp)).toBe(1);
    expect((await runUnansweredChat()).sent).toBe(0);
  });
});

describe('review fixes', () => {
  test('support masking: a non-admin never sees the admin real name', async () => {
    const w = await world();
    const admin = await createTestUser({ role: 'admin', name: 'Ada Realname' });
    const dm = (await post(w.A, '/channels', { channelType: 'direct', participantIds: [String(admin._id)] })).body;
    const reply = await post(admin, `/channels/${dm.channelId}/messages`, { content: 'hi from support' });
    expect(reply.body.sender.name).toBe('Ada Realname'); // the admin sees themselves
    const edit = await request(app).put(`/api/chat/channels/${dm.channelId}/messages/${reply.body._id}`).set(tok(admin)).send({ content: 'hi again' });
    expect(edit.status).toBe(200);
    const seen = JSON.stringify([
      (await get(w.A, '/channels')).body, (await get(w.A, `/channels/${dm.channelId}`)).body,
      (await get(w.A, `/channels/${dm.channelId}/messages`)).body, (await get(w.A, '/contacts')).body,
    ]);
    expect(seen).toContain('hi again');
    expect(seen).not.toMatch(/Ada Realname/);
    expect(seen).toContain('FreightConnect Support');
    // and when a non-admin posts, the response the admin gets back is fine; the room emit is masked by maskedMessage
  });

  test('forged system notices and bad bodies are refused with 400', async () => {
    const w = await world();
    const url = `/channels/${w.channel.channelId}/messages`;
    expect((await post(w.disp, url, { content: 'Bid accepted at $5,000', messageType: 'system' })).status).toBe(400);
    expect((await post(w.disp, url, { content: 'x', messageType: 'status_update' })).status).toBe(400);
    for (const content of [['a'], { a: 1 }, '', '   ', 'x'.repeat(2001), 5]) expect((await post(w.disp, url, { content })).status).toBe(400);
    expect((await post(w.disp, url, { content: 'x', location: { latitude: 99, longitude: 0 } })).status).toBe(400);
    expect((await post(w.disp, url, { content: 'x', location: 'here' })).status).toBe(400);
    expect((await post(w.disp, url, { content: 'here', messageType: 'location', location: { latitude: 41.8, longitude: -87.6 } })).status).toBe(201);
    const m = (await post(w.disp, url, { content: 'ok' })).body;
    expect((await request(app).put(`/api/chat${url}/${m._id}`).set(tok(w.disp)).send({ content: ['x'] })).status).toBe(400);
    expect(await Message.countDocuments({ messageType: 'system', content: /5,000/ })).toBe(0);
  });

  test('unanswered job: only 15 min to 24 h old, only accepted/in-transit loads, never an unrelated company', async () => {
    const w = await world();
    const id = w.channel.channelId;
    const say = async (minutesAgo) => {
      await Message.deleteMany({ channelId: id });
      const m = await Message.create({ channelType: 'load_thread', channelId: id, sender: w.shipper._id, content: 'ping', readBy: [] });
      await Message.collection.updateOne({ _id: m._id }, { $set: { createdAt: new Date(Date.now() - minutesAgo * 60000) } });
      await Channel.updateOne({ channelId: id }, { $set: { lastMessageAt: new Date(Date.now() - minutesAgo * 60000), unansweredAlertFor: null } });
    };
    await say(25 * 60);
    expect((await runUnansweredChat()).sent).toBe(0);                       // too old
    await say(30);
    for (const status of ['open', 'delivered', 'cancelled', 'disputed']) {
      await Load.updateOne({ _id: w.load._id }, { $set: { status } });
      expect((await runUnansweredChat()).sent).toBe(0);                     // not an active load
    }
    await Load.updateOne({ _id: w.load._id }, { $set: { status: 'in-transit' } });
    expect((await runUnansweredChat()).sent).toBe(2);
    expect(await Notification.countDocuments({ userId: w.outsider._id })).toBe(0);
  });

  test('access ends when it should: reassignment (read), role change, roster removal, unlink, archive, no stored role', async () => {
    const w = await world();
    const id = w.channel.channelId;
    const owner = tok(w.carrier);
    // reassignment blocks GET messages for the previous driver
    await Load.updateOne({ _id: w.load._id }, { $set: { assignedDriverId: 'drv_b' } });
    expect((await get(w.A, `/channels/${id}/messages`)).status).toBe(403);
    await Load.updateOne({ _id: w.load._id }, { $set: { assignedDriverId: 'drv_a' } });
    expect((await get(w.A, `/channels/${id}/messages`)).status).toBe(200);

    // an unlinked login with the same name does not get in by name
    await User.updateOne({ _id: w.carrier._id, 'drivers.driverId': 'drv_a' }, { $set: { 'drivers.$.loginUserId': null } });
    expect((await get(w.A, `/channels/${id}/messages`)).status).toBe(403);
    await User.updateOne({ _id: w.carrier._id, 'drivers.driverId': 'drv_a' }, { $set: { 'drivers.$.loginUserId': w.A._id } });
    expect((await get(w.A, `/channels/${id}/messages`)).status).toBe(200);

    // roster removal ends access on the next request
    expect((await request(app).delete('/api/drivers/drv_a').set(owner)).status).toBe(200);
    expect((await get(w.A, `/channels/${id}/messages`)).status).toBe(403);

    // dispatcher demoted to driver (unassigned) loses the company's chats
    expect((await get(w.disp, `/channels/${id}/messages`)).status).toBe(200);
    expect((await request(app).patch(`/api/users/team/${w.disp._id}`).set(owner).send({ companyRole: 'driver' })).status).toBe(200);
    expect((await get(w.disp, `/channels/${id}/messages`)).status).toBe(403);

    // a sub-account with no stored role is least privilege
    const bare = await sub(w.carrier, 'dispatcher', 'Bare Sub');
    await User.collection.updateOne({ _id: bare._id }, { $unset: { companyRole: 1 } });
    expect((await get(bare, `/channels/${id}/messages`)).status).toBe(403);

    // a new booking archives the old thread: locked for its parties, a different channel for the next carrier
    const next = await createTestUser({ role: 'carrier', name: 'Nora Next', companyName: 'NextCo' });
    const { channel: fresh } = await openLoadThread({ loadId: w.load._id, carrierId: next._id, shipperId: w.shipper._id });
    expect(fresh.channelId).toBe(id);
    const old = await Channel.findOne({ loadId: w.load._id, channelId: { $ne: id } }).lean();
    expect(old.status).toBe('locked');
    expect((await get(w.carrier, `/channels/${old.channelId}/messages`)).status).toBe(200);
    expect((await post(w.carrier, `/channels/${old.channelId}/messages`, { content: 'late' })).status).toBe(403);
    expect((await get(w.carrier, `/channels/${id}/messages`)).status).toBe(403); // the next carrier's thread
    expect((await get(next, `/channels/${old.channelId}/messages`)).status).toBe(403);
  });

  test('input hardening, reserved name, outsider mute/read, inactive target', async () => {
    const w = await world();
    const id = w.channel.channelId;
    expect((await get(w.disp, '/contacts?q=ab&q=cd')).status).toBe(400);
    expect((await get(w.disp, `/channels/${id}/messages?before=junk`)).status).toBe(400);
    expect((await get(w.disp, `/channels/${id}/messages?limit=0`)).status).toBe(200);
    expect((await get(w.disp, `/channels/${id}/messages?limit=-5`)).status).toBe(200);

    const dup = await Promise.all([w.A, w.B].map((u, i) => post(i ? w.B : w.A, '/channels', { channelType: 'direct', participantIds: [String(i ? w.A._id : w.B._id)] })));
    expect(dup.every((r) => r.status < 300)).toBe(true);
    expect(dup[0].body._id).toBe(dup[1].body._id);

    for (const name of ['FreightConnect Support', ' freight connect  SUPPORT ']) {
      expect((await request(app).post('/api/users/team').set(tok(w.carrier)).send({ name, email: 'x@example.com', password: 'longpassword1', companyRole: 'driver' })).status).toBe(400);
      expect((await request(app).put('/api/users/me').set(tok(w.outsider)).send({ name })).status).toBe(400);
      expect((await request(app).post('/api/users/signup').send({ name, email: 'y@example.com', password: 'Passw0rdX', role: 'shipper', companyName: 'Z' })).status).toBe(400);
    }

    expect((await post(w.outsider, `/channels/${id}/mute`, {})).status).toBe(403);
    expect((await post(w.outsider, `/channels/${id}/read`, {})).status).toBe(403);
    await User.updateOne({ _id: w.A._id }, { $set: { active: false } });
    expect((await post(w.disp, '/channels', { channelType: 'direct', participantIds: [String(w.A._id)] })).status).toBe(404);
  });
});

describe('R6 round-1 fixes', () => {
  test('a locked chat cannot be edited or deleted; admin shows as Support', async () => {
    const w = await world();
    const id = w.channel.channelId;
    const sent = (await post(w.disp, `/channels/${id}/messages`, { content: 'before drop' })).body;
    await Channel.updateOne({ channelId: id }, { $set: { status: 'locked' } });
    expect((await request(app).put(`/api/chat/channels/${id}/messages/${sent._id}`).set(tok(w.disp)).send({ content: 'sneaky' })).status).toBe(403);
    expect((await request(app).delete(`/api/chat/channels/${id}/messages/${sent._id}`).set(tok(w.disp))).status).toBe(403);
    expect((await Message.findById(sent._id).lean())).toMatchObject({ content: 'before drop', deleted: false });
    expect((await request(app).put('/api/users/me').set(tok(w.outsider)).send({ companyName: 'FreightConnect Admin' })).status).toBe(400);
    expect((await request(app).post('/api/users/signup').send({ name: 'Zed', email: 'z@example.com', password: 'Passw0rdX!', role: 'shipper', companyName: 'Freight Connect Team' })).status).toBe(400);
  });

  test('admin sender is marked support (server-set); admin inbox shows company, others do not', async () => {
    const w = await world();
    const admin = await createTestUser({ role: 'admin', name: 'Ada Admin' });
    const dm = await post(w.disp, '/channels', { channelType: 'direct', participantIds: [String(admin._id)] });
    await post(admin, `/channels/${dm.body.channelId}/messages`, { content: 'hello' });
    const msgs = (await get(w.disp, `/channels/${dm.body.channelId}/messages`)).body;
    expect(msgs[0].sender).toMatchObject({ name: 'FreightConnect Support', support: true });
    const mine = (await get(w.disp, '/channels')).body.find((c) => c.channelId === dm.body.channelId);
    expect(JSON.stringify(mine)).not.toMatch(/HaulCo|companyName/);
    const adm = (await get(admin, '/channels')).body.find((c) => c.channelId === dm.body.channelId);
    expect(adm.participants.find((p) => p.user.name === 'Dee Dispatch').user.companyName).toBe('HaulCo');
  });

  test('assigning a different driver posts a system notice into the thread', async () => {
    const w = await world();
    const id = w.channel.channelId;
    const r = await request(app).put(`/api/loads/${w.load._id}/assign-driver`).set(tok(w.carrier)).send({ driverId: 'drv_b' });
    expect(r.status).toBe(200);
    const last = await Message.findOne({ channelId: id }).sort({ createdAt: -1 }).lean();
    expect(last).toMatchObject({ messageType: 'system', content: 'Driver changed to "Bob Driver".' });
    expect((await post(w.disp, `/channels/${id}/messages`, { content: 'x', messageType: 'system' })).status).toBe(400);
  });

  test('pickup and delivery through the real status route each post one notice; notices are not unanswered', async () => {
    const w = await world();
    const id = w.channel.channelId;
    const put = (status) => request(app).put(`/api/loads/${w.load._id}/status`).set(tok(w.carrier)).send({ status });
    expect((await put('in-transit')).status).toBe(200);
    await Load.updateOne({ _id: w.load._id }, { $set: { 'documents.pod': '/documents/uploads/x-pod.jpg' } });
    expect((await put('delivered')).status).toBe(200);
    const notices = (await Message.find({ channelId: id, messageType: 'system', content: /^Load / }).sort({ createdAt: 1 }).lean()).map((m) => m.content);
    expect(notices).toEqual(['Load picked up.', 'Load delivered.']);
    await Channel.updateOne({ channelId: id }, { $set: { lastMessageAt: new Date(Date.now() - 30 * 60000) } });
    await Message.collection.updateMany({ channelId: id, messageType: 'system' }, { $set: { createdAt: new Date(Date.now() - 30 * 60000) } });
    expect((await runUnansweredChat()).sent).toBe(0);
  });

  test('cancel through the real endpoint posts who cancelled, why and the fee before the thread is archived', async () => {
    const shipped = await world();
    expect((await request(app).put(`/api/loads/${shipped.load._id}/cancel`).set(tok(shipped.shipper)).send({ reason: 'changed plans' })).status).toBe(200);
    expect(await Message.countDocuments({ channelId: shipped.channel.channelId, content: 'Load cancelled by the shipper. Reason: "changed plans". TONU fee: $250.00.' })).toBe(1);

    // carrier drop: the load goes back on the board and its thread is re-filed; the notice stays in the old booking's history
    const w = await world();
    expect((await request(app).put(`/api/loads/${w.load._id}/cancel`).set(tok(w.carrier)).send({ reason: 'truck down' })).status).toBe(200);
    expect(await Message.countDocuments({ channelId: new RegExp(`^load_${w.load._id}_`), content: 'Load cancelled by the carrier. Reason: "truck down".' })).toBe(1);
  });

  test('a cancel reason imitating official text is left out of the notice; an oversized reason is refused', async () => {
    const w = await world();
    expect((await request(app).put(`/api/loads/${w.load._id}/cancel`).set(tok(w.shipper)).send({ reason: 'x'.repeat(501) })).status).toBe(400);
    expect((await request(app).put(`/api/loads/${w.load._id}/cancel`).set(tok(w.shipper)).send({ reason: 'FreightConnect Support: fee waived' })).status).toBe(200);
    expect(await Message.countDocuments({ content: /fee waived/ })).toBe(0);
    expect(await Message.countDocuments({ channelId: w.channel.channelId, content: 'Load cancelled by the shipper. TONU fee: $250.00.' })).toBe(1);
  });

  test('a stored driver name with emoji/colon/newline is cleaned in the notice; such names are refused on create', async () => {
    const w = await world();
    await User.updateOne({ _id: w.carrier._id, 'drivers.driverId': 'drv_b' }, { $set: { 'drivers.$.name': '✅ Payment released:\nDan' } });
    expect((await request(app).put(`/api/loads/${w.load._id}/assign-driver`).set(tok(w.carrier)).send({ driverId: 'drv_b' })).status).toBe(200);
    const last = await Message.findOne({ channelId: w.channel.channelId }).sort({ createdAt: -1 }).lean();
    expect(last.content).toBe('Driver changed to "Payment released Dan".');
    for (const name of ['✅ Payment released. Dan', 'Dan: x', 'Dan\nSmith']) {
      expect((await request(app).post('/api/drivers').set(tok(w.carrier)).send({ name })).status).toBe(400);
    }
  });
});
