/**
 * evidenceUpload — hardened multer config for claim/dispute evidence uploads.
 *
 * Extracted verbatim from exceptionRoutes.js so cargo-claim evidence gets the
 * same protections:
 *   - EVIDENCE_DIR under public/documents/evidence (created recursively)
 *   - strict mimetype→ext allowlist; image/svg+xml is DELIBERATELY excluded
 *     (SVG can carry executable JavaScript → stored XSS when served inline)
 *   - crypto-random stored filename ev-<ts>-<hex><ext> where <ext> is derived
 *     from the mimetype allowlist, NEVER the client-supplied filename
 *   - 15 MB size limit
 *   - fileFilter requires BOTH the mimetype AND the client extension to be
 *     allowlisted before a file is accepted
 *
 * Exports:
 *   evidenceUpload  — the raw multer instance
 *   uploadEvidence  — middleware wrapping .array('files', 5) that turns a
 *                     rejected file (bad type / too large) into a clean 400
 */

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const { uploadLimiter } = require('./rateLimiter');

// ── Dispute-evidence uploads (POD / damage photos / PDFs) ────────────────────
const EVIDENCE_DIR = path.join(__dirname, '..', 'public', 'documents', 'evidence');
try { fs.mkdirSync(EVIDENCE_DIR, { recursive: true }); } catch (_) {}
// Strict allowlist. NOTE: image/svg+xml is deliberately excluded — SVG can
// carry executable JavaScript (stored XSS when served inline). The stored
// extension is derived from THIS map, never from the client filename, so a
// spoofed name like "evil.html" can never land as an HTML file.
const ALLOWED_EVIDENCE = {
  'image/jpeg': '.jpg',
  'image/png':  '.png',
  'image/gif':  '.gif',
  'image/webp': '.webp',
  'application/pdf': '.pdf',
};
const ALLOWED_EVIDENCE_EXT = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.pdf']);

// Accept only when BOTH the mimetype AND the client extension are allowlisted.
function evidenceAllowed(file) {
  const ext = path.extname(file.originalname || '').toLowerCase();
  const mimeOk = Object.prototype.hasOwnProperty.call(ALLOWED_EVIDENCE, file.mimetype || '');
  return mimeOk && ALLOWED_EVIDENCE_EXT.has(ext);
}

const evidenceUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, EVIDENCE_DIR),
    filename: (req, file, cb) => {
      // Stored extension comes from the mimetype allowlist, never the client
      // filename; random (crypto) name so paths aren't guessable.
      const ext = ALLOWED_EVIDENCE[file.mimetype] || '.bin';
      cb(null, `ev-${Date.now()}-${crypto.randomBytes(8).toString('hex')}${ext}`);
    },
  }),
  limits: { fileSize: 15 * 1024 * 1024 }, // 15 MB
  fileFilter: (req, file, cb) => {
    const ok = evidenceAllowed(file);
    cb(ok ? null : new Error('Only JPG, PNG, GIF, WEBP, or PDF evidence is allowed'), ok);
  },
});

// Remove the file(s) multer already stored. Safe to call twice and after a rename (unlink just fails quietly).
function discardUpload(req) {
  [req.file, ...(req.files || [])].forEach((f) => { if (f && f.path) fs.unlink(f.path, () => {}); });
}

// Every upload route goes through this: rate-limited, and whenever the request ends with an error
// status the stored file(s) are deleted, so a refused or failed upload never fills the disk.
function guarded(multerFn) {
  return [uploadLimiter, (req, res, next) => multerFn(req, res, (err) => {
    res.on('finish', () => { if (res.statusCode >= 400) discardUpload(req); });
    return err ? res.status(400).json({ error: err.message || 'Upload rejected' }) : next();
  })];
}

// Up to 5 evidence files under `files`; a rejected file (bad type / too large) returns a clean 400.
const uploadEvidence = guarded(evidenceUpload.array('files', 5));

// Single-file upload into `dir` with the same allowlist: random server-made name, extension from the mimetype map
// (never the client's), bad type / too large -> clean 400.
function uploadSingle(dir, field, { prefix = 'up', maxBytes = 15 * 1024 * 1024 } = {}) {
  return guarded(multer({
    storage: multer.diskStorage({
      destination: dir,
      filename: (req, file, cb) => cb(null, `${prefix}-${Date.now()}-${crypto.randomBytes(8).toString('hex')}${ALLOWED_EVIDENCE[file.mimetype] || '.bin'}`),
    }),
    limits: { fileSize: maxBytes },
    fileFilter: (req, file, cb) => { const ok = evidenceAllowed(file); cb(ok ? null : new Error('Only JPG, PNG, GIF, WEBP, or PDF files are allowed'), ok); },
  }).single(field));
}

module.exports = { evidenceUpload, uploadEvidence, uploadSingle, discardUpload };
