/**
 * Integration: PUT /users/me validation + email-change re-auth + sub-account
 * company lock, and team members being forced to change the owner-set password.
 */

require('../setup');
const express = require('express');
const request = require('supertest');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const User = require('../../models/User');
const { createTestUser, generateToken } = require('../helpers');

const app = express();
app.use(express.json());
app.use('/api/users', require('../../routes/userRoutes'));

const put = (token, body) =>
  request(app).put('/api/users/me').set('Authorization', `Bearer ${token}`).send(body);

describe('PUT /api/users/me', () => {
  let user, token;
  beforeEach(async () => {
    user = await createTestUser({
      role: 'carrier', companyName: 'Acme Trucking',
      email: `me-${Date.now()}@acme.com`, password: await bcrypt.hash('RightPass1!', 10),
    });
    token = generateToken(user);
  });

  test('invalid email -> 400', async () => {
    expect((await put(token, { email: 'not-an-email' })).status).toBe(400);
  });

  test('object-valued field -> 400', async () => {
    expect((await put(token, { phone: { $ne: null } })).status).toBe(400);
    expect((await put(token, { name: ['a'] })).status).toBe(400);
  });

  test('email change needs the correct current password', async () => {
    const email = `new-${Date.now()}@acme.com`;
    const missing = await put(token, { email });
    expect(missing.status).toBe(400);
    expect(missing.body.error).toMatch(/required/);
    const wrong = await put(token, { email, currentPassword: 'WrongPass1!' });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error).toBe('Current password is incorrect');
    const ok = await put(token, { email, currentPassword: 'RightPass1!' });
    expect(ok.status).toBe(200);
    expect(ok.body.email).toBe(email);
    expect(ok.body.password).toBeUndefined();
  });

  test('duplicate email -> 409', async () => {
    const other = await createTestUser({ role: 'shipper', email: `dup-${Date.now()}@acme.com` });
    const res = await put(token, { email: other.email, currentPassword: 'RightPass1!' });
    expect(res.status).toBe(409);
  });

  test('unchanged email without password -> 200, no secrets in response', async () => {
    const res = await put(token, { email: user.email, name: 'Renamed' });
    expect(res.status).toBe(200);
    expect(res.body.name).toBe('Renamed');
    expect(res.body.password).toBeUndefined();
    expect(res.body.mfa && res.body.mfa.secret).toBeUndefined();
  });

  test('driver sub-account cannot change company name (403) but may resend it unchanged', async () => {
    const driver = await createTestUser({
      role: 'carrier', companyRole: 'driver', companyName: 'Acme Trucking',
      email: `drv-${Date.now()}@acme.com`,
    });
    const dToken = jwt.sign({ userId: driver._id, role: 'carrier', companyRole: 'driver' }, process.env.JWT_SECRET);
    expect((await put(dToken, { companyName: 'Other Co' })).status).toBe(403);
    expect((await put(dToken, { companyName: 'Acme Trucking', mcNumber: '' })).status).toBe(200);
  });
});

describe('POST /api/users/team', () => {
  test('new team member must change the owner-chosen password', async () => {
    const owner = await createTestUser({ role: 'carrier', companyRole: 'owner', companyName: 'Acme Trucking' });
    const email = `tm-${Date.now()}@acme.com`;
    const res = await request(app).post('/api/users/team')
      .set('Authorization', `Bearer ${generateToken(owner)}`)
      .send({ name: 'Tina', email, password: 'TempPass123', companyRole: 'dispatcher' });
    expect(res.status).toBe(201);
    expect((await User.findById(res.body.member._id)).mustChangePassword).toBe(true);

    const login = await request(app).post('/api/users/login').send({ email, password: 'TempPass123' });
    expect(login.status).toBe(200);
    expect(login.body.user.mustChangePassword).toBe(true);
  });
});

describe('account takeover paths', () => {
  test('nobody signs up as an admin', async () => {
    const r = await request(app).post('/api/users/signup').send({ name: 'Eve', email: `eve-${Date.now()}@x.com`, password: 'Str0ng!Pass', role: 'admin' });
    expect(r.status).toBe(400);
    expect(await User.countDocuments({ role: 'admin' })).toBe(0);
  });

  test('two-step sign-in that is on cannot be reset without a code', async () => {
    const user = await createTestUser({ role: 'shipper' });
    await User.updateOne({ _id: user._id }, { $set: { 'mfa.enabled': true, 'mfa.secret': 'OLDSECRET' } });
    const r = await request(app).post('/api/users/mfa/setup').set('Authorization', `Bearer ${generateToken(user)}`);
    expect([409, 503]).toContain(r.status); // 503 when the two-step library is not installed
    expect((await User.findById(user._id).select('+mfa.secret')).mfa).toMatchObject({ enabled: true, secret: 'OLDSECRET' });
  });

  test('taking another company\'s name does not rewrite that company\'s record', async () => {
    const Company = require('../../models/Company');
    const victim = await Company.create({ name: 'Blue Line Freight', normalized: require('../../utils/companyNormalize')('Blue Line Freight'), mcNumber: 'MC111', type: 'carrier', status: 'active' });
    const eve = await createTestUser({ role: 'shipper', companyRole: 'owner', companyName: 'Eve Co' });
    await put(generateToken(eve), { companyName: 'BLUE LINE FREIGHT', mcNumber: 'MC999', type: 'shipper' });
    expect(await Company.findById(victim._id)).toMatchObject({ name: 'Blue Line Freight', mcNumber: 'MC111', type: 'carrier' });
  });
});

test('a second profile save, once linked to that company, still does not rewrite its record', async () => {
  const Company = require('../../models/Company');
  const victim = await Company.create({ name: 'Red Line Freight', normalized: require('../../utils/companyNormalize')('Red Line Freight'), mcNumber: 'MC111', type: 'carrier', status: 'active' });
  const eve = await createTestUser({ role: 'shipper', companyRole: 'owner', companyName: 'Eve Co' });
  await put(generateToken(eve), { companyName: 'Red Line Freight' });
  await put(generateToken(eve), { companyName: 'RED LINE FREIGHT', mcNumber: 'MC999', type: 'shipper' });
  expect(await Company.findById(victim._id)).toMatchObject({ name: 'Red Line Freight', mcNumber: 'MC111', type: 'carrier' });
});

describe('forgot-password and FMCSA start when email / the FMCSA key are off', () => {
  const post = (body) => request(app).post('/api/users/forgot-password').send(body);

  test('email unconfigured: identical result for an existing and an unknown address', async () => {
    const u = await createTestUser({ role: 'carrier', email: 'known@acme.com' });
    const a = await post({ email: u.email });
    const b = await post({ email: 'nobody@nowhere.com' });
    expect(a.status).toBe(200);
    expect(a.body).toEqual(b.body);
    expect(a.body.emailAvailable).toBe(false);
  });

  test('email configured: the old neutral response', async () => {
    process.env.EMAIL_USER = 'x@example.com'; process.env.EMAIL_PASS = 'pw';
    try {
      const r = await post({ email: 'nobody@nowhere.com' });
      expect(r.body).toEqual({ message: 'If an account exists, a reset link has been sent.' });
    } finally { process.env.EMAIL_USER = ''; process.env.EMAIL_PASS = ''; }
  });

  test('FMCSA start with no key: flag, numbers saved, status stays pending', async () => {
    const vApp = express();
    vApp.use(express.json());
    vApp.use('/api/verification', require('../../routes/verificationRoutes'));
    const c = await createTestUser({ role: 'carrier', verification: { status: 'unverified' } });
    const r = await request(vApp).post('/api/verification/carrier/start').set('Authorization', `Bearer ${generateToken(c)}`).send({ mcNumber: 'MC123456', dotNumber: '7654321' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ manualReview: true, status: 'pending' });
    expect(await User.findById(c._id)).toMatchObject({ mcNumber: '123456', dotNumber: '7654321', verification: { status: 'pending' } });
  });
});

test('admin override to verified notifies the carrier exactly once', async () => {
  const Notification = require('../../models/Notification');
  const vApp = express();
  vApp.use(express.json());
  vApp.use('/api/verification', require('../../routes/verificationRoutes'));
  const admin = await createTestUser({ role: 'admin' });
  const c = await createTestUser({ role: 'carrier', fleet: [{ truckId: 'T1' }] });
  const r = await request(vApp).put(`/api/verification/admin/override/${c._id}`).set('Authorization', `Bearer ${generateToken(admin)}`).send({ status: 'verified' });
  expect(r.status).toBe(200);
  const n = await Notification.find({ userId: c._id });
  expect(n).toHaveLength(1);
  expect(n[0].title).toBe('Your account is verified');
});

describe('no FMCSA key: already-reviewed carriers and the status flag', () => {
  const vApp = express();
  vApp.use(express.json());
  vApp.use('/api/verification', require('../../routes/verificationRoutes'));
  const auth = (u) => ({ Authorization: `Bearer ${generateToken(u)}` });

  test.each(['verified', 'rejected', 'suspended'])('start for a %s carrier is 409 and changes nothing', async (status) => {
    const c = await createTestUser({ role: 'carrier', mcNumber: '111', verification: { status, suspensionReason: status === 'suspended' ? 'admin' : null } });
    const r = await request(vApp).post('/api/verification/carrier/start').set(auth(c)).send({ mcNumber: '999', dotNumber: '888' });
    expect(r.status).toBe(409);
    const after = await User.findById(c._id);
    expect(after.verification.status).toBe(status);
    expect(after.mcNumber).toBe('111');
    expect(after.dotNumber).toBeFalsy();
  });

  test('unverified carrier: typed numbers go to the self-declared fields, not verification.*; status endpoint flags manual review', async () => {
    const c = await createTestUser({ role: 'carrier', verification: { status: 'unverified' } });
    const r = await request(vApp).post('/api/verification/carrier/start').set(auth(c)).send({ mcNumber: 'MC555', dotNumber: '4444' });
    expect(r.body.manualReview).toBe(true);
    const after = await User.findById(c._id);
    expect(after).toMatchObject({ mcNumber: '555', dotNumber: '4444' });
    expect(after.verification.mcNumber).toBeFalsy();
    const s = await request(vApp).get('/api/verification/carrier/status').set(auth(c));
    expect(s.body).toMatchObject({ status: 'pending', manualReview: true, fmcsaOff: true, fmcsaChecked: false, mcNumber: '555', dotNumber: '4444' });
  });

  test('override to suspended sends the suspended text', async () => {
    const Notification = require('../../models/Notification');
    const admin = await createTestUser({ role: 'admin' });
    const c = await createTestUser({ role: 'carrier' });
    await request(vApp).put(`/api/verification/admin/override/${c._id}`).set(auth(admin)).send({ status: 'suspended' });
    const n = await Notification.find({ userId: c._id });
    expect(n).toHaveLength(1);
    expect(n[0]).toMatchObject({ title: 'Account suspended', body: 'Your account has been suspended. Contact us for help.' });
  });
});
