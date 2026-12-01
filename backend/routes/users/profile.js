// The signed-in user's own profile, documents, matching preferences and onboarding.
const express = require("express");
const bcrypt = require("bcrypt");
const { body } = require("express-validator");
const User = require("../../models/User");
const auth = require("../../middlewares/authMiddleware");
const validate = require("../../middlewares/validate");
const multer = require('multer');
const upload = multer({ dest: 'uploads/', limits: { fileSize: 15 * 1024 * 1024 } });
const Company = require('../../models/Company');
const companyNormalize = require('../../utils/companyNormalize');
const { setFileCookie } = require('../../middlewares/fileAccess');

const router = express.Router();

// ----------------------
// 4) Get User Profile
// GET user profile
router.get('/me', auth, async (req, res) => {
  try {
    const user = await User.findById(req.user.userId).select('-password');
    if (!user) return res.status(404).json({ error: "User not found" });
    setFileCookie(res, req.user); // keeps document links working for sessions that began before the cookie existed
    res.json(user);
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch profile" });
  }
});
// PUT user profile
const profileValidation = [
  body('name').optional().isString().trim().notEmpty().isLength({ max: 120 }).withMessage('Name must be 1-120 characters'),
  body('email').optional().isString().isEmail().normalizeEmail().withMessage('Valid email is required'),
  body('currentPassword').optional().isString().isLength({ max: 200 }).withMessage('Invalid current password'),
  body('phone').optional().isString().isLength({ max: 30 }).withMessage('Phone must be a string up to 30 characters'),
  body('companyName').optional().isString().trim().isLength({ max: 120 }).withMessage('Company name must be a string up to 120 characters'),
  body('mcNumber').optional().isString().isLength({ max: 20 }).withMessage('MC number must be a string up to 20 characters'),
  body('dotNumber').optional().isString().isLength({ max: 20 }).withMessage('DOT number must be a string up to 20 characters'),
  body('type').optional({ values: 'falsy' }).isIn(['carrier', 'shipper', 'broker', 'other']).withMessage('Invalid company type'),
];

router.put('/me', auth, profileValidation, validate, async (req, res) => {
  try {
    const { name, email, phone, companyName, mcNumber, dotNumber, type, currentPassword } = req.body;
    const user = await User.findById(req.user.userId).select('+password');
    if (!user) return res.status(404).json({ error: "User not found" });

    // Sub-accounts (dispatcher/driver) must not change company identity fields.
    // Decided from the database record, never from token claims.
    if (user.parentAccountId || ['dispatcher', 'driver'].includes(user.companyRole)) {
      const company = type ? await Company.findById(user.companyId).select('type') : null;
      const changed =
        (companyName && companyName !== user.companyName) ||
        (mcNumber && mcNumber !== (user.mcNumber || '')) ||
        (dotNumber && dotNumber !== (user.dotNumber || '')) ||
        (type && (!company || company.type !== type));
      if (changed) return res.status(403).json({ error: 'Only the account owner can change company details' });
    }

    // Changing the login email requires re-entering the current password.
    if (email && email !== user.email) {
      if (!currentPassword) {
        return res.status(400).json({ error: 'Current password is required to change your email' });
      }
      if (!(await bcrypt.compare(currentPassword, user.password))) {
        return res.status(400).json({ error: 'Current password is incorrect' });
      }
      if (await User.exists({ email, _id: { $ne: user._id } })) {
        return res.status(409).json({ error: 'A user already exists with this email' });
      }
    }

    // A sub-account's name is set by its company owner (it identifies the driver on the roster): it cannot rename itself.
    if (user.parentAccountId && name != null && name !== user.name) {
      return res.status(403).json({ error: 'Your name is managed by your company account owner.' });
    }
    user.name = name ?? user.name;
    user.email = email ?? user.email;
    user.phone = phone ?? user.phone;
    user.companyName = companyName ?? user.companyName;
    if (typeof mcNumber !== 'undefined') user.mcNumber = mcNumber;
    if (typeof dotNumber !== 'undefined') user.dotNumber = dotNumber;

    let company = null;
    if (companyName) {
      const norm = companyNormalize(companyName);

      // Try to find by normalized name
      company = await Company.findOne({ normalized: norm });

      if (!company) {
        // Create new company if not found
        company = await Company.create({
          name: companyName,
          normalized: norm,
          mcNumber,
          dotNumber,
          type: type || undefined,
          status: 'active'
        });
      } else if (String(company._id) === String(user.companyId) && company.name !== companyName) {
        // Own company, same normalized name (e.g. LLC added/removed). A record that belongs to
        // another account is joined as at signup, never rewritten.
        company.name = companyName;
        if (typeof mcNumber !== 'undefined') company.mcNumber = mcNumber;
        if (typeof dotNumber !== 'undefined') company.dotNumber = dotNumber;
        if (typeof type !== 'undefined') company.type = type;
        await company.save();
      }
      user.companyId = company._id;
      user.companyName = company.name;
    }

    const saved = await user.save();
    const updatedUser = saved.toObject();
    delete updatedUser.password;
    res.json(updatedUser);
  } catch (err) {
    if (err.code === 11000) return res.status(409).json({ error: 'A user already exists with this email' });
    console.error("PUT /me error:", err);
    res.status(500).json({ error: "Failed to update profile" });
  }
});

router.post('/me/upload-doc', auth, upload.single('file'), async (req, res) => {
  try {
    const docType = req.body.docType; // "insurance", "authority", "business_license", etc.
    if (!req.file) return res.status(400).json({ error: "No file uploaded" });
    // Save file info to user.documents
    const user = await User.findById(req.user.userId);
    if (!user) return res.status(404).json({ error: "User not found" });

    if (!user.documents) user.documents = {};
    user.documents[docType] = {
      url: `/uploads/${req.file.filename}`, // Or your cloud storage url
      uploaded: true,
      name: req.file.originalname
    };
    await user.save();
    res.json(user.documents[docType]);
  } catch (err) {
    console.error("Upload doc error:", err);
    res.status(500).json({ error: "Failed to upload document" });
  }
});

// ----------------------------------------
// PUT /api/users/me/preferences — save carrier matching preferences
// ----------------------------------------
router.put('/me/preferences', auth, async (req, res) => {
  try {
    if (req.user.role !== 'carrier') {
      return res.status(403).json({ error: 'Only carriers can set matching preferences' });
    }
    const { equipmentTypes, preferredLanes, preferredRegions, minRate, maxMileage, homeBase } = req.body;
    const update = {};
    if (equipmentTypes !== undefined) update['preferences.equipmentTypes'] = equipmentTypes;
    if (preferredLanes !== undefined) update['preferences.preferredLanes'] = preferredLanes;
    if (preferredRegions !== undefined) update['preferences.preferredRegions'] = preferredRegions;
    if (minRate !== undefined) update['preferences.minRate'] = Number(minRate);
    if (maxMileage !== undefined) update['preferences.maxMileage'] = maxMileage ? Number(maxMileage) : null;
    if (homeBase !== undefined) update['preferences.homeBase'] = homeBase;

    // Company-wide operating cost: integer cents 1..2000 or null to clear. Stored on the
    // company OWNER's doc (that is what GET /loads reads); drivers may not change it.
    const { costPerMileCents } = req.body;
    if (costPerMileCents !== undefined) {
      if (req.user.companyRole && req.user.companyRole !== 'owner') {
        return res.status(403).json({ error: 'Only the company owner can change the cost per mile' });
      }
      if (costPerMileCents !== null && !(Number.isInteger(costPerMileCents) && costPerMileCents >= 1 && costPerMileCents <= 2000)) {
        return res.status(400).json({ error: 'costPerMileCents must be an integer between 1 and 2000, or null' });
      }
      const ownerId = req.user.companyOwnerId || req.user.userId;
      await User.findByIdAndUpdate(ownerId, { $set: { 'preferences.costPerMileCents': costPerMileCents } });
    }

    if (Object.keys(update).length === 0) {
      const me = await User.findById(req.user.userId).select('preferences').lean();
      return res.json({ preferences: me.preferences });
    }
    const user = await User.findByIdAndUpdate(req.user.userId, { $set: update }, { new: true });
    res.json({ preferences: user.preferences });
  } catch (err) {
    console.error('Error saving preferences:', err);
    res.status(500).json({ error: 'Failed to save preferences' });
  }
});

// ----------------------------------------
// PUT /api/users/me/onboarding — wizard per-step save + completion
// Body (per-step): { step, role, data: { companyInfo, equipmentTypes, preferredLanes, fleet, shipmentTypes, primaryLanes, ... } }
// Body (complete):  { complete: true, role }
// Maps wizard fields onto whitelisted safe profile fields.
// ----------------------------------------
router.put('/me/onboarding', auth, async (req, res) => {
  try {
    const { data, complete } = req.body || {};
    const update = {};

    // Final completion signal from the wizard
    if (complete === true) {
      update.onboardingComplete = true;
    }

    // Per-step data — whitelist safe profile fields only
    if (data && typeof data === 'object') {
      const info = data.companyInfo;
      if (info && typeof info === 'object') {
        if (typeof info.name === 'string' && info.name.trim()) update.companyName = info.name.trim();
        if (typeof info.dotNumber === 'string') update.dotNumber = info.dotNumber;
        if (typeof info.mcNumber === 'string') update.mcNumber = info.mcNumber;
      }
      if (Array.isArray(data.equipmentTypes)) {
        update['preferences.equipmentTypes'] = data.equipmentTypes;
      }
      // Carrier preferred lanes OR shipper primary lanes → preferences.preferredLanes
      const lanes = Array.isArray(data.preferredLanes)
        ? data.preferredLanes
        : (Array.isArray(data.primaryLanes) ? data.primaryLanes : null);
      if (lanes) {
        update['preferences.preferredLanes'] = lanes
          .filter(l => l && l.origin && l.destination)
          .map(l => ({ origin: String(l.origin), destination: String(l.destination) }));
      }
      // Shipper shipment equipment preferences
      if (data.shipmentTypes && Array.isArray(data.shipmentTypes.equipment)) {
        update['preferences.equipmentTypes'] = data.shipmentTypes.equipment;
      }
    }

    if (Object.keys(update).length === 0) {
      // Nothing to persist (e.g. document-only step) — still a success
      return res.json({ success: true });
    }

    const user = await User.findByIdAndUpdate(
      req.user.userId,
      { $set: update },
      { new: true }
    ).select('-password');
    if (!user) return res.status(404).json({ error: 'User not found' });

    res.json({ success: true, user });
  } catch (err) {
    console.error('PUT /me/onboarding error:', err.message);
    res.status(500).json({ error: 'Failed to save onboarding progress' });
  }
});

// ----------------------------------------
// PUT /api/users/me/onboarding-complete — durably mark onboarding done (also used for "Skip")
// ----------------------------------------
router.put('/me/onboarding-complete', auth, async (req, res) => {
  try {
    await User.findByIdAndUpdate(req.user.userId, { $set: { onboardingComplete: true } });
    res.json({ success: true });
  } catch (err) {
    console.error('PUT /me/onboarding-complete error:', err.message);
    res.status(500).json({ error: 'Failed to complete onboarding' });
  }
});

module.exports = router;
