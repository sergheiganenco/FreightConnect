const express = require('express');
const router = express.Router();
const { body } = require('express-validator');
const auth = require('../middlewares/authMiddleware');
const validate = require('../middlewares/validate');
const { managerOnly } = require('../middlewares/companyRoles');
const User = require('../models/User');
const Load = require('../models/Load');
const Settlement = require('../models/Settlement');
const { encrypt, maskField } = require('../utils/fieldCrypto');
const { isReservedName, NAME_CHARS } = require('../utils/reservedNames');
const { bulkImport } = require('../utils/bulkImport');

const ALLOWED_ENDORSEMENTS = ['hazmat', 'tanker', 'doubles_triples', 'passenger', 'school_bus'];

/**
 * Return a driver subdoc as a plain object with the CDL number masked. Never
 * return the live Mongoose subdoc from a read path — masking it in place and
 * then saving would overwrite the ciphertext with the mask.
 */
function sanitizeDriver(driver) {
  const d = typeof driver.toObject === 'function' ? driver.toObject() : { ...driver };
  if (d.licenseNumber) d.licenseNumber = maskField(d.licenseNumber);
  return d;
}

// Coerce a driver pay config to safe integer-cents values (settlement math relies
// on these). Returns undefined when nothing usable is supplied so the schema
// default applies.
const PAY_TYPES = ['per_mile', 'per_load', 'percentage', 'flat'];
function sanitizePay(pay) {
  if (!pay || typeof pay !== 'object') return undefined;
  const intCents = (v) => Math.max(0, Math.round(Number(v) || 0));
  const out = {
    type: PAY_TYPES.includes(pay.type) ? pay.type : 'percentage',
    perMileCents: intCents(pay.perMileCents),
    perLoadCents: intCents(pay.perLoadCents),
    percentage: Math.min(100, Math.max(0, Number(pay.percentage) || 0)),
    flatCents: intCents(pay.flatCents),
  };
  return out;
}

// ── Helper: generate a roster-unique driverId ───────────────────────────────
function generateDriverId(existingDrivers = []) {
  const existing = new Set(existingDrivers.map((d) => d.driverId));
  let id;
  do {
    id = 'drv_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  } while (existing.has(id));
  return id;
}

// A roster entry nobody filled in and nothing refers to: safe to remove when its login moves to another entry.
async function isPlaceholder(companyId, d) {
  if (d.phone || d.licenseNumber || d.licenseExpiry || d.medicalCardExpiry || d.assignedTruckId) return false;
  const [onLoad, onSettlement] = await Promise.all([
    Load.exists({ acceptedBy: companyId, assignedDriverId: d.driverId }),
    Settlement.exists({ companyOwnerId: companyId, driverId: d.driverId }),
  ]);
  return !onLoad && !onSettlement;
}

// ── GET /  — list my drivers ────────────────────────────────────────────────
router.get('/', auth, async (req, res) => {
  try {
    if (req.user.role !== 'carrier') return res.status(403).json({ error: 'Carriers only' });
    const user = await User.findById(req.user.companyOwnerId || req.user.userId);
    if (!user) return res.status(404).json({ error: 'User not found' });
    res.json((user.drivers || []).map(sanitizeDriver));
  } catch (err) {
    console.error('[drivers GET] failed:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

const driverName = (chain) => chain.isString().trim().isLength({ min: 1, max: 80 }).withMessage('Driver name is required (1-80 characters)')
  .bail().matches(NAME_CHARS).withMessage('Driver name may use letters, digits, spaces and . - apostrophes only')
  .custom((v) => !isReservedName(v)).withMessage('That name is reserved');

// ── POST /  — add a driver (owner/dispatcher only) ──────────────────────────
router.post(
  '/',
  auth,
  managerOnly,
  [driverName(body('name'))],
  validate,
  async (req, res) => {
    try {
      if (req.user.role !== 'carrier') return res.status(403).json({ error: 'Carriers only' });
      const user = await User.findById(req.user.companyOwnerId || req.user.userId);
      if (!user) return res.status(404).json({ error: 'User not found' });

      const {
        name, phone, licenseNumber, licenseState, licenseExpiry,
        endorsements, hazmatExpiry, pay,
      } = req.body;
      // Canonical field is medicalCardExpiry; accept the web form's legacy
      // `medicalExpiry` alias too (a silent mismatch here lost the date entirely).
      const medicalCardExpiry = req.body.medicalCardExpiry ?? req.body.medicalExpiry;

      const driver = {
        driverId: generateDriverId(user.drivers),
        name: String(name).trim(),
        phone: phone || undefined,
        // CDL number is PII — encrypt at rest (AES-256-GCM); masked on read.
        licenseNumber: licenseNumber ? encrypt(String(licenseNumber).trim()) : undefined,
        licenseState: licenseState || undefined,
        licenseExpiry: licenseExpiry || undefined,
        endorsements: Array.isArray(endorsements) ? endorsements : [],
        hazmatExpiry: hazmatExpiry || undefined,
        medicalCardExpiry: medicalCardExpiry || undefined,
        pay: sanitizePay(pay),
        status: 'active',
        createdAt: new Date(),
      };

      user.drivers.push(driver);
      await user.save();

      const created = user.drivers[user.drivers.length - 1];
      res.status(201).json(sanitizeDriver(created));
    } catch (err) {
      console.error('[drivers POST] failed:', err.message);
      res.status(500).json({ error: 'Server error' });
    }
  }
);

// ── POST /bulk  — import many drivers (all-or-nothing; ?dryRun=true to validate) ──
// Roster only; login accounts are NOT created. Pay config uses schema defaults.
router.post(
  '/bulk',
  auth,
  managerOnly,
  [body('drivers').isArray({ min: 1 }).withMessage('drivers must be a non-empty array')],
  validate,
  (req, res) => bulkImport(req, res, {
    arrayName: 'drivers',
    bodyKey: 'drivers',
    idField: 'driverId',
    genId: (taken) => {
      let id;
      do { id = generateDriverId([]); } while (taken.has(id.toLowerCase()));
      return id;
    },
    parseRow: (raw, r, err) => {
      let endorsements = [];
      if (raw.endorsements !== undefined && raw.endorsements !== null && raw.endorsements !== '') {
        if (!Array.isArray(raw.endorsements) || raw.endorsements.some((e) => typeof e !== 'string')) {
          err('endorsements', 'endorsements must be a list of strings');
        } else {
          if (raw.endorsements.length > ALLOWED_ENDORSEMENTS.length) err('endorsements', 'Too many endorsements');
          endorsements = [...new Set(raw.endorsements.map((e) => e.trim().toLowerCase()).filter(Boolean))];
          const bad = endorsements.find((e) => !ALLOWED_ENDORSEMENTS.includes(e));
          if (bad) err('endorsements', `Unknown endorsement "${bad}". Allowed: ${ALLOWED_ENDORSEMENTS.join(', ')}`);
        }
      }
      let licenseState = r.get('licenseState', { max: 2 });
      if (licenseState !== undefined) {
        licenseState = licenseState.toUpperCase();
        if (!/^[A-Z]{2}$/.test(licenseState)) { err('licenseState', 'licenseState must be 2 letters'); licenseState = undefined; }
      }
      const licenseNumber = r.get('licenseNumber', { max: 50 });
      return {
        driverId: r.get('driverId', { max: 50 }),
        name: (() => { const n = r.get('name', { required: true, max: 80 }); if (n && (!NAME_CHARS.test(n) || isReservedName(n))) err('name', 'Driver name has characters that are not allowed, or is reserved'); return n; })(),
        phone: r.get('phone', { max: 30 }),
        licenseNumber: licenseNumber ? encrypt(licenseNumber) : undefined, // PII, same as single-create
        licenseState,
        licenseExpiry: r.date('licenseExpiry'),
        endorsements,
        hazmatExpiry: r.date('hazmatExpiry'),
        medicalCardExpiry: r.date('medicalCardExpiry'),
        status: r.oneOf('status', ['active', 'inactive', 'on_leave'], 'active'),
        createdAt: new Date(),
      };
    },
  })
);

// ── PUT /endorsements  — set carrier-level endorsements ─────────────────────
// (defined before /:driverId so 'endorsements' isn't matched as a driverId)
router.put(
  '/endorsements',
  auth,
  managerOnly,
  [body('endorsements').isArray().withMessage('endorsements must be an array')],
  validate,
  async (req, res) => {
    try {
      if (req.user.role !== 'carrier') return res.status(403).json({ error: 'Carriers only' });
      const user = await User.findById(req.user.companyOwnerId || req.user.userId);
      if (!user) return res.status(404).json({ error: 'User not found' });

      const filtered = req.body.endorsements.filter((e) => ALLOWED_ENDORSEMENTS.includes(e));
      user.carrierEndorsements = filtered;
      await user.save();

      res.json({ carrierEndorsements: user.carrierEndorsements });
    } catch (err) {
      console.error('[drivers PUT endorsements] failed:', err.message);
      res.status(500).json({ error: 'Server error' });
    }
  }
);

// ── GET /compliance-alerts  — expiring credentials ──────────────────────────
router.get('/compliance-alerts', auth, async (req, res) => {
  try {
    if (req.user.role !== 'carrier') return res.status(403).json({ error: 'Carriers only' });
    const user = await User.findById(req.user.companyOwnerId || req.user.userId);
    if (!user) return res.status(404).json({ error: 'User not found' });

    const now = Date.now();
    const DAY = 24 * 60 * 60 * 1000;
    const WINDOW = 30; // days

    const fields = [
      { field: 'licenseExpiry', issue: 'CDL license expiring' },
      { field: 'hazmatExpiry', issue: 'Hazmat endorsement expiring' },
      { field: 'medicalCardExpiry', issue: 'Medical card expiring' },
    ];

    const alerts = [];
    for (const driver of user.drivers || []) {
      for (const { field, issue } of fields) {
        const expiry = driver[field];
        if (!expiry) continue;
        const expiresAt = new Date(expiry);
        const daysRemaining = Math.floor((expiresAt.getTime() - now) / DAY);
        if (daysRemaining <= WINDOW) {
          alerts.push({
            driverId: driver.driverId,
            name: driver.name,
            issue: daysRemaining < 0 ? issue.replace('expiring', 'expired') : issue,
            field,
            expiresAt,
            daysRemaining,
          });
        }
      }
    }

    // Soonest-to-expire first
    alerts.sort((a, b) => a.daysRemaining - b.daysRemaining);
    res.json(alerts);
  } catch (err) {
    console.error('[drivers compliance-alerts] failed:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

// ── PUT /:driverId  — update a driver (owner/dispatcher only) ────────────────
// ── GET /logins — the company's driver logins, and which roster driver each is linked to ──
// A roster driver linked to a login is the one who gets load assignments, next-load notices and the
// hours check from that login's log. Owner and dispatchers only.
router.get('/logins', auth, managerOnly, async (req, res) => {
  try {
    if (req.user.role !== 'carrier') return res.status(403).json({ error: 'Carriers only' });
    const companyId = req.user.companyOwnerId || req.user.userId;
    const [owner, logins] = await Promise.all([
      User.findById(companyId).select('drivers.driverId drivers.name drivers.loginUserId').lean(),
      User.find({ parentAccountId: companyId, companyRole: 'driver', active: { $ne: false } }).select('name email').sort({ name: 1 }).lean(),
    ]);
    const linked = new Map(((owner && owner.drivers) || []).filter((d) => d.loginUserId).map((d) => [String(d.loginUserId), d]));
    res.json({ data: logins.map((u) => ({
      _id: u._id, name: u.name, email: u.email,
      linkedDriverId: linked.get(String(u._id))?.driverId || null,
      linkedDriverName: linked.get(String(u._id))?.name || null,
    })) });
  } catch (err) {
    console.error('[drivers logins] failed:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

router.put('/:driverId', auth, managerOnly, [driverName(body('name').optional())], validate, async (req, res) => {
  try {
    if (req.user.role !== 'carrier') return res.status(403).json({ error: 'Carriers only' });
    const user = await User.findById(req.user.companyOwnerId || req.user.userId);
    if (!user) return res.status(404).json({ error: 'User not found' });

    const driver = user.drivers.find((d) => d.driverId === req.params.driverId);
    if (!driver) return res.status(404).json({ error: 'Driver not found' });

    // Normalize the web form's legacy alias to the canonical field
    if (req.body.medicalExpiry !== undefined && req.body.medicalCardExpiry === undefined) {
      req.body.medicalCardExpiry = req.body.medicalExpiry;
    }

    const touched = []; // logins whose chat access changes with a (un)link: disconnected after saving
    // Link (or unlink) this roster driver to one of the company's driver logins.
    if (req.body.loginUserId !== undefined) {
      const id = req.body.loginUserId;
      touched.push(driver.loginUserId);
      if (id === null || id === '') {
        driver.loginUserId = null;
      } else {
        if (!require('mongoose').isValidObjectId(id)) return res.status(400).json({ error: 'Invalid login' });
        const ok = await User.exists({ _id: id, parentAccountId: user._id, companyRole: 'driver', active: { $ne: false } });
        if (!ok) return res.status(400).json({ error: 'That login is not an active driver login in your company.' });
        // One login, one roster driver: linking it here moves it from whichever entry held it. An entry that was
        // only ever a placeholder for that login (made when the login was created) is removed, so the person
        // is not on the roster twice.
        const previous = user.drivers.find((d) => d.driverId !== driver.driverId && d.loginUserId && String(d.loginUserId) === String(id));
        if (previous) {
          touched.push(previous.loginUserId);
          previous.loginUserId = null;
          if (await isPlaceholder(user._id, previous)) user.drivers.pull(previous._id);
        }
        driver.loginUserId = id;
        touched.push(id);
      }
    }

    const allowed = [
      'name', 'phone', 'licenseNumber', 'licenseState', 'licenseExpiry',
      'endorsements', 'hazmatExpiry', 'medicalCardExpiry', 'status',
    ];
    for (const key of allowed) {
      if (req.body[key] === undefined) continue;
      if (key === 'licenseNumber') {
        // CDL number is PII — encrypt at rest. A client that renders the masked
        // value ("****6789") and submits the form unchanged would otherwise
        // overwrite the real CDL with the mask, so ignore masked echoes.
        const raw = String(req.body[key]).trim();
        if (/^\*{4}/.test(raw)) continue;
        driver.licenseNumber = encrypt(raw);
        continue;
      }
      driver[key] = req.body[key];
    }
    // Pay config is a nested object — sanitize to integer cents before storing.
    if (req.body.pay !== undefined) {
      const p = sanitizePay(req.body.pay);
      if (p) driver.pay = p;
    }

    await user.save();
    for (const id of touched.filter(Boolean)) await auth.revokeSessions(id, { disconnect: true });
    res.json(sanitizeDriver(driver));
  } catch (err) {
    console.error('[drivers PUT] failed:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

// ── DELETE /:driverId  — remove a driver (owner/dispatcher only) ─────────────
router.delete('/:driverId', auth, managerOnly, async (req, res) => {
  try {
    if (req.user.role !== 'carrier') return res.status(403).json({ error: 'Carriers only' });
    const user = await User.findById(req.user.companyOwnerId || req.user.userId);
    if (!user) return res.status(404).json({ error: 'User not found' });

    const idx = user.drivers.findIndex((d) => d.driverId === req.params.driverId);
    if (idx === -1) return res.status(404).json({ error: 'Driver not found' });

    const loginId = await require('../services/driverLink').loginForDriver(user._id, user.drivers[idx]);
    user.drivers.splice(idx, 1);
    await user.save();
    if (loginId) await auth.revokeSessions(loginId, { disconnect: true }); // live chat rooms are re-checked on reconnect

    res.json({ success: true });
  } catch (err) {
    console.error('[drivers DELETE] failed:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;
