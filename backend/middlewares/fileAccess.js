/**
 * fileAccess.js — nobody opens a stored document without being signed in.
 *
 * Files under /documents are opened by the browser as plain links (new tab, <a href>), which cannot carry the
 * Authorization header. So every time a session is confirmed (login, token refresh, GET /users/me) the server also sets
 * an HttpOnly cookie scoped to /documents. It is signed with a key derived from JWT_SECRET, so it is NOT a session
 * token: it cannot be used on the API, and script on the page cannot read it.
 *
 * A file named after a load (<loadId>-bol.pdf, -ratecon.pdf, -invoice.pdf, -pod.*) is served only to that load's
 * shipper company, carrier company, or an admin; a settlement statement only to its carrier company or an admin.
 * Every other file is resolved to the record that stores its path and judged against that record's parties
 * (ownerAllows below). A file no record owns is admin-only: unknown ownership fails closed.
 */
const jwt = require('jsonwebtoken');

const COOKIE = 'fc_files';
const DAY_MS = 24 * 60 * 60 * 1000;
const fileSecret = () => `${process.env.JWT_SECRET}:files`;

/** Call wherever a session is issued or confirmed. `user` = req.user-like { userId, role, companyOwnerId }. */
function setFileCookie(res, { userId, role, companyOwnerId, companyRole }) {
  try {
    const token = jwt.sign({ uid: String(userId), role, cid: String(companyOwnerId || userId), cr: companyRole || 'owner' }, fileSecret(), { expiresIn: '1d' });
    res.cookie(COOKIE, token, {
      httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', maxAge: DAY_MS, path: '/documents',
    });
  } catch (err) { console.error('[fileAccess] cookie not set:', err.message); }
}
function clearFileCookie(res) { res.clearCookie(COOKIE, { path: '/documents' }); }

function identityOf(req) {
  const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`).exec(req.headers.cookie || '');
  if (m) {
    try { const c = jwt.verify(decodeURIComponent(m[1]), fileSecret()); return { uid: c.uid, role: c.role, cid: c.cid, cr: c.cr }; } catch (_) { /* fall through */ }
  }
  // API clients (the phone app) send the session token itself.
  const h = req.headers.authorization || '';
  if (h.startsWith('Bearer ')) {
    try { const c = jwt.verify(h.slice(7), process.env.JWT_SECRET); return { uid: String(c.userId), role: c.role, cid: String(c.companyOwnerId || c.userId), cr: c.companyRole || 'owner' }; } catch (_) { /* not signed in */ }
  }
  return null;
}

const same = (a, b) => a != null && b != null && String(a) === String(b);

/**
 * Non-load files, by the directory they are served from. True only when a record that stores this file names the caller:
 *  evidence -> Claim (claimant/respondent company) or Exception (parties of its load)
 *  receipts -> Expense (the carrier account that logged it)
 *  uploads  -> verification documents (the uploader, or its company's non-driver accounts)
 */
async function ownerAllows(dir, name, who) {
  const url = `/documents/${dir}${name}`;
  if (dir === 'evidence') {
    const claim = await require('../models/Claim').findOne({ evidenceUrls: url }).select('claimant respondent').lean();
    if (claim && (same(claim.claimant, who.cid) || same(claim.respondent, who.cid))) return true;
    const ex = await require('../models/Exception').find({ evidenceUrls: url }).select('loadId').lean();
    const loads = ex.length ? await require('../models/Load').find({ _id: { $in: ex.map((e) => e.loadId) } }).select('postedBy acceptedBy').lean() : [];
    return loads.some((l) => same(l.postedBy, who.cid) || same(l.acceptedBy, who.cid));
  }
  if (dir === 'receipts') return !!(await require('../models/Expense').exists({ receiptUrl: url, carrier: who.uid }));
  if (dir === 'uploads') {
    const owner = await require('../models/User').findOne({ $or: [
      { 'verification.documentsOnFile.filename': name.slice(1) }, { 'shipperVerification.documentsOnFile.filename': name.slice(1) },
    ] }).select('_id').lean();
    // The uploader, or its company's managers (never a driver login: W-9 and insurance papers carry tax ids).
    return !!owner && (same(owner._id, who.uid) || (same(owner._id, who.cid) && who.cr !== 'driver'));
  }
  return false;
}

async function requireFileAccess(req, res, next) {
  try {
    const who = identityOf(req);
    if (!who) return res.status(401).type('text/plain').send('Sign in to open this document.');
    // A deactivated or deleted account loses its documents at once, like it loses the API (same cached check).
    const blocked = await require('./authMiddleware').accountBlockReason(who.uid);
    if (blocked === 'deactivated' || blocked === 'not_found') { clearFileCookie(res); return res.status(401).type('text/plain').send('Sign in to open this document.'); }
    // Judge the SAME name the file server will serve: decode it once, and refuse anything that is not one plain file
    // name (no folders, no dot segments, no encoded separators), so no spelling of a path can dodge the check below.
    let name;
    try { name = decodeURIComponent(req.path); } catch (_) { return res.status(400).end(); }
    if (!/^\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name.includes('..')) return res.status(404).end();
    req.url = name; // served exactly as checked
    if (who.role !== 'admin') {
      const m = /^\/([a-f0-9]{24})-/i.exec(name);
      let allowed = false;
      if (m && /-settlement\.pdf$/i.test(name)) {
        const s = await require('../models/Settlement').findById(m[1]).select('companyOwnerId').lean();
        // Same rule as the settlements API: the owning company's managers only, never its drivers.
        allowed = !!s && same(s.companyOwnerId, who.cid) && who.cr !== 'driver';
      } else {
        const load = m && await require('../models/Load').findById(m[1]).select('postedBy acceptedBy').lean();
        // A 24-hex prefix that is not a load is not a load document: judge it like any other file.
        allowed = load ? same(load.postedBy, who.cid) || same(load.acceptedBy, who.cid) : await ownerAllows(req.baseUrl.split('/').pop(), name, who);
      }
      if (!allowed) return res.status(404).end();
    }
    res.setHeader('Cache-Control', 'private, no-store');
    next();
  } catch (err) {
    console.error('[fileAccess] failed:', err.message);
    res.status(500).end();
  }
}

// Static-file headers. PDFs and plain images stay inline (the app embeds PDFs and opens receipts in a tab); anything else
// that a browser could render (html, svg, ...) is forced to a download under a sandbox CSP.
const hardenUploads = (res, file) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (!/\.(pdf|jpe?g|png|gif|webp)$/i.test(file)) {
    res.setHeader('Content-Disposition', 'attachment');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  }
};

module.exports = { setFileCookie, clearFileCookie, requireFileAccess, hardenUploads };
