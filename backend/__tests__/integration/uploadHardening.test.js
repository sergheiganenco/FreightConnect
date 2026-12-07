/**
 * Integration: uploads accept only pdf/images under server-made names; the removed test-pdf route is gone;
 * a dispute cannot grant file access by naming someone else's file.
 */
require('../setup');
const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');
const Exception = require('../../models/Exception');
const Expense = require('../../models/Expense');
const { createTestUser, createTestLoad, generateToken } = require('../helpers');
const { requireFileAccess, setFileCookie } = require('../../middlewares/fileAccess');

const root = path.join(__dirname, '..', '..', 'public', 'documents');
const io = { to: () => ({ emit: () => {} }) };
const app = express();
app.use(express.json());
app.use('/api/loads', require('../../routes/loadRoutes')(io));
app.use('/api/documents', require('../../routes/documentRoutes'));
app.use('/api/expenses', require('../../routes/expenseRoutes'));
app.use('/documents/evidence', requireFileAccess, express.static(path.join(root, 'evidence')));
app.use('/api/verification', require('../../routes/verificationRoutes'));
app.use('/documents/uploads', requireFileAccess, express.static(path.join(root, 'uploads')));
app.get('/cookie/:id/:role', (req, res) => { setFileCookie(res, { userId: req.params.id, role: req.params.role }); res.end(); });
const bearer = (u) => ({ Authorization: `Bearer ${generateToken(u)}` });

describe('upload hardening', () => {
  const made = [];
  afterAll(() => made.forEach((f) => { try { fs.unlinkSync(f); } catch (_) { /* gone */ } }));

  test('test-pdf route is gone', async () => {
    const u = await createTestUser({ role: 'carrier' });
    expect((await request(app).get('/api/documents/test-pdf/x.pdf').set(bearer(u))).status).toBe(404);
  });

  test('html and svg are rejected on verification upload, POD and receipt; a pdf gets a server-made name', async () => {
    const shipper = await createTestUser({ role: 'shipper' });
    const carrier = await createTestUser({ role: 'carrier' });
    const load = await createTestLoad(shipper._id, { status: 'accepted', acceptedBy: carrier._id });
    const exp = await Expense.create({ carrier: carrier._id, category: 'fuel', amountCents: 1000, date: new Date() });
    const bad = [['evil.html', 'text/html'], ['evil.svg', 'image/svg+xml'], ['evil.html', 'image/png'], ['evil.svg', 'application/pdf']];
    for (const [filename, contentType] of bad) {
      const file = [Buffer.from('<script>1</script>'), { filename, contentType }];
      expect((await request(app).post('/api/verification/carrier/documents').set(bearer(carrier)).field('docType', 'coi').attach('file', ...file)).status).toBe(400);
      expect((await request(app).post(`/api/documents/pod/${load._id}`).set(bearer(carrier)).attach('file', ...file)).status).toBe(400);
      expect((await request(app).post(`/api/documents/upload-pod/${load._id}`).set(bearer(carrier)).attach('file', ...file)).status).toBe(400);
      expect((await request(app).post(`/api/expenses/${exp._id}/receipt`).set(bearer(carrier)).attach('receipt', ...file)).status).toBe(400);
    }
    const ok = await request(app).post('/api/verification/carrier/documents').set(bearer(carrier)).field('docType', 'coi').attach('file', Buffer.from('%PDF-1.4'), { filename: 'a.pdf', contentType: 'application/pdf' });
    expect(ok.status).toBe(200);
    expect(ok.body.filename).toMatch(/^doc-\d+-[a-f0-9]{16}\.pdf$/);
    made.push(path.join(root, 'uploads', ok.body.filename));
    const rc = await request(app).post(`/api/expenses/${exp._id}/receipt`).set(bearer(carrier)).attach('receipt', Buffer.from('x'), { filename: 'r.png', contentType: 'image/png' });
    expect(rc.status).toBe(200);
    expect(rc.body.receiptUrl).toMatch(/^\/documents\/receipts\/rcpt-\d+-[a-f0-9]{16}\.png$/);
    made.push(path.join(root, 'receipts', path.basename(rc.body.receiptUrl)));
  });

  test('a dispute naming someone else\'s file does not open that file', async () => {
    const shipper = await createTestUser({ role: 'shipper' });
    const carrier = await createTestUser({ role: 'carrier' });
    const load = await createTestLoad(shipper._id, { status: 'in-transit', acceptedBy: carrier._id });
    // Ownership via Exception is only consulted for evidence/ files, so the victim file lives there.
    const victim = `ev-${Date.now()}-aaaaaaaaaaaaaaaa.pdf`;
    fs.mkdirSync(path.join(root, 'evidence'), { recursive: true });
    fs.writeFileSync(path.join(root, 'evidence', victim), 'secret');
    made.push(path.join(root, 'evidence', victim));
    const res = await request(app).put(`/api/loads/${load._id}/dispute`).set(bearer(shipper)).send({ reason: 'x', evidenceUrls: [`/documents/evidence/${victim}`] });
    expect(res.status).toBe(200);
    expect((await Exception.findOne({ loadId: load._id })).evidenceUrls).toEqual([]);
    const cookie = (await request(app).get(`/cookie/${shipper._id}/shipper`)).headers['set-cookie'][0].split(';')[0];
    expect((await request(app).get(`/documents/evidence/${victim}`).set('Cookie', cookie)).status).toBe(404);
  });

  test('verification documents: html is refused, a pdf gets a server-made name, a refused upload leaves no file', async () => {
    const carrier = await createTestUser({ role: 'carrier' });
    const shipper = await createTestUser({ role: 'shipper' });
    const dir = path.join(root, 'uploads');
    const pdf = [Buffer.from('%PDF-1.4'), { filename: 'My W9.pdf', contentType: 'application/pdf' }];
    expect((await request(app).post('/api/verification/carrier/documents').set(bearer(carrier)).field('docType', 'w9')
      .attach('file', Buffer.from('<script>1</script>'), { filename: 'a.html', contentType: 'text/html' })).status).toBe(400);
    const ok = await request(app).post('/api/verification/carrier/documents').set(bearer(carrier)).field('docType', 'w9').attach('file', ...pdf);
    expect(ok.status).toBe(200);
    expect(ok.body.filename).toMatch(/^doc-\d+-[a-f0-9]{16}\.pdf$/);
    made.push(path.join(dir, ok.body.filename));
    // refused after multer stored it (wrong role, bad docType): the file is removed again
    const before = fs.readdirSync(dir).length;
    expect((await request(app).post('/api/verification/carrier/documents').set(bearer(shipper)).field('docType', 'w9').attach('file', ...pdf)).status).toBe(403);
    expect((await request(app).post('/api/verification/carrier/documents').set(bearer(carrier)).field('docType', 'nope').attach('file', ...pdf)).status).toBe(400);
    await new Promise((r) => setTimeout(r, 100));
    expect(fs.readdirSync(dir).length).toBe(before);
  });
});
