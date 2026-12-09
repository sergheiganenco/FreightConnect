// Company team: the owner adds and manages dispatcher and driver logins.
const express = require("express");
const bcrypt = require("bcrypt");
const { body } = require("express-validator");
const User = require("../../models/User");
const auth = require("../../middlewares/authMiddleware");
const validate = require("../../middlewares/validate");
const { isReservedName } = require('../../utils/reservedNames');

const router = express.Router();

// ----------------------
// 3b) Company team (sub-accounts): dispatchers & drivers under one company
// ----------------------

// Load the acting user and confirm they are a company OWNER (only owners manage the team).
async function requireOwner(req, res) {
  const owner = await User.findById(req.user.userId).select('companyRole companyId companyName role active');
  if (!owner) { res.status(404).json({ error: 'User not found' }); return null; }
  if (owner.companyRole !== 'owner') {
    res.status(403).json({ error: 'Only the company owner can manage team members' });
    return null;
  }
  return owner;
}

// GET /api/users/team — list the owner's sub-accounts
router.get('/team', auth, async (req, res) => {
  try {
    const owner = await requireOwner(req, res);
    if (!owner) return;
    const members = await User.find({ parentAccountId: owner._id })
      .select('name email companyRole active createdAt')
      .sort({ createdAt: -1 });
    res.json({ members });
  } catch (err) {
    console.error('[team] list failed:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/users/team — owner creates a dispatcher or driver sub-account
router.post('/team',
  auth,
  [
    body('name').trim().notEmpty().withMessage('Name is required').custom((v) => !isReservedName(v)).withMessage('That name is reserved'),
    body('email').isEmail().normalizeEmail().withMessage('Valid email is required'),
    body('password').isLength({ min: 8 }).withMessage('Password must be at least 8 characters'),
    body('companyRole').isIn(['dispatcher', 'driver']).withMessage('companyRole must be dispatcher or driver'),
  ],
  validate,
  async (req, res) => {
    try {
      const owner = await requireOwner(req, res);
      if (!owner) return;

      const { name, email, password, companyRole } = req.body;
      const existing = await User.findOne({ email });
      if (existing) return res.status(400).json({ error: 'A user already exists with this email' });

      const hashedPassword = await bcrypt.hash(password, 10);
      const member = await User.create({
        name,
        email,
        password: hashedPassword,
        // Sub-accounts inherit the company's marketplace role + company identity.
        role: owner.role,
        companyRole,
        parentAccountId: owner._id,
        companyId: owner.companyId || undefined,
        companyName: owner.companyName || undefined,
        emailVerified: true, // provisioned by a trusted owner, not self-signup
        mustChangePassword: true, // owner-chosen password is temporary
        active: true,
      });
      // A carrier driver's login is tied to the roster straight away, so loads can be assigned to it.
      if (companyRole === 'driver' && owner.role === 'carrier') {
        try { await require('../../services/driverLink').linkNewDriverLogin(owner, member); } catch (e) { console.error('[team] roster link failed (non-fatal):', e.message); }
      }

      res.status(201).json({
        member: {
          _id: member._id, name: member.name, email: member.email,
          companyRole: member.companyRole, active: member.active,
        },
      });
    } catch (err) {
      if (err.code === 11000) return res.status(400).json({ error: 'A user already exists with this email' });
      console.error('[team] create failed:', err.message);
      res.status(500).json({ error: 'Server error' });
    }
  }
);

// PATCH /api/users/team/:id — owner updates a sub-account (name / active toggle)
router.patch('/team/:id', auth, async (req, res) => {
  try {
    const owner = await requireOwner(req, res);
    if (!owner) return;

    const member = await User.findById(req.params.id);
    if (!member || String(member.parentAccountId) !== String(owner._id)) {
      return res.status(404).json({ error: 'Team member not found' });
    }

    if (isReservedName(req.body.name)) return res.status(400).json({ error: 'That name is reserved' });
    if (typeof req.body.name === 'string' && req.body.name.trim()) member.name = req.body.name.trim();
    if (typeof req.body.active === 'boolean') member.active = req.body.active;
    const roleChanged = ['dispatcher', 'driver'].includes(req.body.companyRole) && req.body.companyRole !== member.companyRole;
    if (roleChanged) member.companyRole = req.body.companyRole;
    await member.save();

    // Make an active-status change take effect immediately (bypass the TTL cache),
    // so a deactivated member's existing token stops working right away.
    await auth.revokeSessions(member._id, { disconnect: member.active === false || roleChanged });

    res.json({
      member: {
        _id: member._id, name: member.name, email: member.email,
        companyRole: member.companyRole, active: member.active,
      },
    });
  } catch (err) {
    console.error('[team] update failed:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;
