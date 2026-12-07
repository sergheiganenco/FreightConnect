/**
 * Integration: an uploaded file opens only for the parties of the record that stores it (and admins); unowned files are admin-only.
 */
require('../setup');
const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');
const User = require('../../models/User');
const Claim = require('../../models/Claim');
const Exception = require('../../models/Exception');
const Expense = require('../../models/Expense');
const { createTestUser, createTestLoad } = require('../helpers');
const { requireFileAccess, setFileCookie, hardenUploads } = require('../../middlewares/fileAccess');

const root = path.join(__dirname, '..', '..', 'public', 'documents');
const app = express();
for (const d of ['uploads', 'evidence', 'receipts']) app.use(`/documents/${d}`, requireFileAccess, express.static(path.join(root, d), { setHeaders: hardenUploads }));
app.get('/cookie/:id/:role', (req, res) => { setFileCookie(res, { userId: req.params.id, role: req.params.role, companyOwnerId: req.query.cid, companyRole: req.query.cr }); res.end(); });
// `company` = { owner, role }: act as a sub-account of that owner's company.
const get = async (url, user, company) => {
  const r = request(app).get(url);
  const q = company ? `?cid=${company.owner._id}&cr=${company.role}` : '';
  if (user) r.set('Cookie', (await request(app).get(`/cookie/${user._id}/${user.role}${q}`)).headers['set-cookie'][0].split(';')[0]);
  return r;
};

describe('file ownership', () => {
  const made = [];
  afterAll(() => made.forEach((f) => { try { fs.unlinkSync(f); } catch (_) { /* gone */ } }));
  const put = (dir, name) => { fs.mkdirSync(path.join(root, dir), { recursive: true }); const f = path.join(root, dir, name); fs.writeFileSync(f, 'x'); made.push(f); return `/documents/${dir}/${name}`; };

  test('evidence, receipts, verification documents and unowned files', async () => {
    const shipper = await createTestUser({ role: 'shipper' });
    const carrier = await createTestUser({ role: 'carrier' });
    const stranger = await createTestUser({ role: 'carrier' });
    const admin = await createTestUser({ role: 'admin' });
    const load = await createTestLoad(shipper._id, { status: 'accepted', acceptedBy: carrier._id });

    const claimFile = put('evidence', `ev-c-${Date.now()}.png`);
    await Claim.collection.insertOne({ loadId: load._id, claimant: shipper._id, respondent: carrier._id, evidenceUrls: [claimFile] });
    const exFile = put('evidence', `ev-e-${Date.now()}.png`);
    await Exception.collection.insertOne({ loadId: load._id, filedBy: shipper._id, evidenceUrls: [exFile] });
    const rcpt = put('receipts', `rcpt_${Date.now()}.png`);
    await Expense.collection.insertOne({ carrier: carrier._id, loadId: null, receiptUrl: rcpt });
    const vname = `${Date.now()}_w9.pdf`;
    const vdoc = put('uploads', vname);
    await User.updateOne({ _id: carrier._id }, { $set: { 'verification.documentsOnFile': [{ docType: 'w9', filename: vname }] } });
    const orphan = put('uploads', `${Date.now()}.pdf`);
    const orphanEv = put('evidence', `ev-o-${Date.now()}.png`);

    for (const f of [claimFile, exFile]) {
      for (const u of [shipper, carrier, admin]) expect((await get(f, u)).status).toBe(200);
      expect((await get(f, stranger)).status).toBe(404);
      expect((await get(f)).status).toBe(401);
    }
    expect((await get(rcpt, carrier)).status).toBe(200);
    expect((await get(rcpt, admin)).status).toBe(200);
    expect((await get(rcpt, shipper)).status).toBe(404);
    expect((await get(rcpt, stranger)).status).toBe(404);
    expect((await get(vdoc, carrier)).status).toBe(200);
    expect((await get(vdoc, admin)).status).toBe(200);
    expect((await get(vdoc, stranger)).status).toBe(404);
    expect((await get(vdoc, shipper)).status).toBe(404);
    expect((await get(vdoc)).status).toBe(401);
    // company level: a driver login is refused the W-9, a manager of the company is not
    const driver = await createTestUser({ role: 'carrier' });
    const manager = await createTestUser({ role: 'carrier' });
    expect((await get(vdoc, driver, { owner: carrier, role: 'driver' })).status).toBe(404);
    expect((await get(vdoc, manager, { owner: carrier, role: 'manager' })).status).toBe(200);
    expect((await get(vdoc, carrier, { owner: carrier, role: 'owner' })).status).toBe(200);
    for (const f of [orphan, orphanEv]) {
      expect((await get(f, shipper)).status).toBe(404);
      expect((await get(f, admin)).status).toBe(200);
    }
    // traversal and unknown names
    for (const p of ['/documents/evidence/..%2Fuploads%2F' + vname, '/documents/uploads/%2e%2e%2fapp.js']) {
      expect((await get(p, admin)).status).not.toBe(200);
      expect((await get(p, stranger)).status).not.toBe(200);
    }
    expect((await get('/documents/uploads/nope.pdf', stranger)).status).toBe(404);
    expect((await get('/documents/uploads/nope.pdf', admin)).status).toBe(404);
  });

  test('files that could render are served as downloads under a sandbox CSP; pdf and images stay inline', async () => {
    const admin = await createTestUser({ role: 'admin' });
    const html = put('uploads', `${Date.now()}-x.html`);
    const svg = put('uploads', `${Date.now()}-x.svg`);
    const pdf = put('uploads', `${Date.now()}-x.pdf`);
    for (const f of [html, svg]) {
      const r = await get(f, admin);
      expect(r.status).toBe(200);
      expect(r.headers['content-disposition']).toBe('attachment');
      expect(r.headers['content-security-policy']).toMatch(/sandbox/);
      expect(r.headers['x-content-type-options']).toBe('nosniff');
    }
    const r = await get(pdf, admin);
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['content-disposition']).toBeUndefined();
  });
});
