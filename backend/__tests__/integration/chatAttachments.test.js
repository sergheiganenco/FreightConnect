/** Integration: chat message attachments must be our own evidence files. */
require('../setup');
const express = require('express');
const request = require('supertest');
const Channel = require('../../models/Channel');
const { createTestUser, generateToken } = require('../helpers');

const app = express();
app.use(express.json());
app.use('/api/chat', require('../../routes/chatRoutes'));

test('bad attachment urls are rejected with 400; a valid upload path is accepted', async () => {
  const a = await createTestUser({ role: 'shipper' });
  const b = await createTestUser({ role: 'carrier' });
  const channelId = `direct_${a._id}_${b._id}`;
  await Channel.create({ channelType: 'direct', channelId, participants: [{ user: a._id, role: 'shipper' }, { user: b._id, role: 'carrier' }] });
  const send = (body) => request(app).post(`/api/chat/channels/${channelId}/messages`).set({ Authorization: `Bearer ${generateToken(a)}` }).send({ content: 'hi', ...body });

  for (const url of ['//evil.example/x', 'javascript:alert(1)', 'https://evil.example/a', '/documents/../etc/passwd', '/documents/uploads/a.pdf', '/documents/evidence/../uploads/a.pdf']) {
    expect((await send({ attachments: [{ url, filename: 'f' }] })).status).toBe(400);
  }
  expect((await send({ attachments: Array(11).fill({ url: '/documents/evidence/ev-a.pdf' }) })).status).toBe(400);
  expect((await send({})).status).toBe(201);
  const ok = await send({ attachments: [{ url: '/documents/evidence/ev-a.pdf', filename: 'a.pdf' }] });
  expect(ok.status).toBe(201);
  expect(ok.body.attachments[0].url).toBe('/documents/evidence/ev-a.pdf');
});
