/** Integration: GET /api/admin/loads/:id/record is admin-only, read-only, and leaks no secrets. */
require('../setup');
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const Message = require('../../models/Message');
const Channel = require('../../models/Channel');
const Bid = require('../../models/Bid');
const StatusHistory = require('../../models/StatusHistory');
const jwt = require('jsonwebtoken');
const AuditLog = require('../../models/AuditLog');
const { createTestUser, generateToken, createTestLoad } = require('../helpers');

const app = express();
app.use(express.json());
app.use('/api/admin', require('../../routes/adminRoutes'));

test('admin reads documents, timeline and messages; others are refused; no secrets in the payload', async () => {
  const admin = await createTestUser({ role: 'admin' });
  const shipper = await createTestUser({ role: 'shipper', stripe: { customerId: 'cus_SECRETSTRIPE' }, resetPasswordToken: 'RESETTOKENVALUE' });
  const carrier = await createTestUser({ role: 'carrier' });
  const load = await createTestLoad(shipper._id, {
    status: 'delivered', acceptedBy: carrier._id, deliveredAt: new Date(),
    documents: { bol: '/documents/uploads/abc-bol.pdf' },
    pickupSignature: { dataUrl: 'data:image/png;base64,SECRETIMAGE', signerName: 'Dana Driver', signedAt: new Date() },
  });
  await Channel.create({ channelType: 'load_thread', channelId: `load_${load._id}`, loadId: load._id, participants: [{ user: shipper._id, role: 'shipper' }, { user: carrier._id, role: 'carrier' }] });
  const ch = `load_${load._id}`;
  const mk = (extra) => Message.create({ channelType: 'load_thread', channelId: ch, sender: shipper._id, content: 'x', readBy: [], ...extra });
  await mk({ content: 'gate code 4411' });
  await mk({ content: 'deleted one', deleted: true });
  await mk({ content: 'a', attachments: [{ url: '//evil.example/x', filename: 'e1' }, { url: 'javascript:alert(1)', filename: 'e2' }, { url: '/documents/uploads/../x', filename: 'e3' }, { url: '/documents/uploads/ok.pdf', filename: 'ok' }] });
  const other = await createTestUser({ role: 'carrier' });
  const dm = `direct_${shipper._id}_${carrier._id}`;
  await Channel.create({ channelType: 'direct', channelId: dm, participants: [{ user: shipper._id, role: 'shipper' }, { user: carrier._id, role: 'carrier' }] });
  await Message.create({ channelType: 'direct', channelId: dm, sender: shipper._id, content: 'private dm', readBy: [] });
  await Bid.create({ loadId: load._id, carrierId: carrier._id, amount: 2400, history: [{ actor: 'carrier', action: 'placed', amount: 2400 }] });
  await StatusHistory.create({ entityType: 'load', entityId: load._id, fromStatus: 'accepted', toStatus: 'delivered', changedBy: carrier._id });

  const get = (id, token) => request(app).get(`/api/admin/loads/${id}/record`).set(token ? { Authorization: `Bearer ${token}` } : {});
  const res = await get(load._id, generateToken(admin));
  expect(res.status).toBe(200);
  const d = res.body.data;
  expect(d.documents.map((x) => x.type)).toEqual(expect.arrayContaining(['Bill of lading', 'Pickup signature (driver)']));
  expect(d.documents.find((x) => x.type === 'Bill of lading').url).toBe('/documents/uploads/abc-bol.pdf');
  const tl = d.timeline.map((e) => e.text);
  expect(tl).toContain('Load posted');
  expect(tl.some((t) => t.startsWith('Status accepted to delivered'))).toBe(true);
  expect(d.timeline.some((e) => /Bid placed/.test(e.text))).toBe(true);
  expect(d.messages).toHaveLength(3);
  expect(d.messages.map((m) => m.text)).not.toContain('private dm');
  expect(d.messages[0].text).toBe('gate code 4411');
  expect(d.messages[0].sender.name).toBeTruthy();
  const del = d.messages.find((m) => m.text === 'deleted one');
  expect(del.deleted).toBe(true);
  expect(d.messages[0].deleted).toBe(false);
  const att = Object.fromEntries(d.messages[2].attachments.map((a) => [a.filename, a.url]));
  expect(att).toEqual({ e1: null, e2: null, e3: null, ok: '/documents/uploads/ok.pdf' });
  const raw = JSON.stringify(res.body);
  for (const bad of ['SECRETIMAGE', 'SECRETSTRIPE', 'RESETTOKENVALUE', 'password', 'dataUrl']) expect(raw.toLowerCase()).not.toContain(bad.toLowerCase());

  expect((await get(load._id, generateToken(shipper))).status).toBe(403);
  expect((await get(load._id, generateToken(carrier))).status).toBe(403);
  expect((await get(load._id)).status).toBe(401);
  const sub = jwt.sign({ userId: carrier._id, role: 'carrier', companyRole: 'driver', companyOwnerId: other._id }, process.env.JWT_SECRET);
  expect((await get(load._id, sub)).status).toBe(403);
  expect((await get('not-an-id', generateToken(admin))).status).toBe(400);
  expect((await get(new mongoose.Types.ObjectId(), generateToken(admin))).status).toBe(404);
  // read-only: no write verb exists on the route
  expect((await request(app).post(`/api/admin/loads/${load._id}/record`).set({ Authorization: `Bearer ${generateToken(admin)}` })).status).toBe(404);
  // the read is written to the audit log (fire-and-forget, so wait for it)
  let entry = null;
  for (let i = 0; i < 20 && !entry; i++) { entry = await AuditLog.findOne({ entity: 'load', action: 'READ', entityId: String(load._id) }); if (!entry) await new Promise((r) => setTimeout(r, 50)); }
  expect(entry).toBeTruthy();
  expect(String(entry.userId)).toBe(String(admin._id));
});
