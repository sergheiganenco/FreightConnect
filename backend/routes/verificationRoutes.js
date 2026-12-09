const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const { body } = require('express-validator');
const auth = require('../middlewares/authMiddleware');
const { uploadSingle } = require('../middlewares/evidenceUpload');
const validate = require('../middlewares/validate');
const User = require('../models/User');
const fmcsaService = require('../services/fmcsaService');
const trustScoreService = require('../services/trustScoreService');

// Verification document uploads: allowlisted type, server-made name, 10 MB cap (same destination as before).
const DOC_DIR = path.join(__dirname, '../public/documents/uploads');
const docUpload = {
  single: (field) => uploadSingle(DOC_DIR, field, { prefix: 'doc', maxBytes: 10 * 1024 * 1024 }),
};
const expiresAtOk = [body('expiresAt').optional({ values: 'falsy' }).isISO8601().withMessage('expiresAt must be a date (YYYY-MM-DD)')];

// Delete a replaced document from disk. Only server-made names (doc-<ts>-<hex>.<ext>) qualify, so no path can escape DOC_DIR.
function removeOldDoc(filename) {
  if (/^doc-\d+-[a-f0-9]{16}\.\w+$/.test(filename || '')) fs.unlink(path.join(DOC_DIR, filename), () => {});
}

// ----------------------------------------
// POST /api/verification/carrier/start
// Submit MC/DOT number — trigger FMCSA lookup
// ----------------------------------------
router.post(
  '/carrier/start',
  auth,
  [
    body('mcNumber').optional({ values: 'falsy' }).custom((v) => !!fmcsaService.normalizeMc(v)).withMessage('mcNumber must be 1-8 digits, optionally prefixed with MC'),
    body('dotNumber').optional({ values: 'falsy' }).custom((v) => !!fmcsaService.normalizeDot(v)).withMessage('dotNumber must be 1-8 digits'),
  ],
  validate,
  async (req, res) => {
    try {
      if (req.user.role !== 'carrier') {
        return res.status(403).json({ error: 'Only carriers can start carrier verification' });
      }

      const { mcNumber, dotNumber } = req.body;
      if (!mcNumber && !dotNumber) {
        return res.status(400).json({ error: 'Provide at least one of: mcNumber, dotNumber' });
      }

      const user = await User.findById(req.user.userId);
      if (!user) return res.status(404).json({ error: 'User not found' });

      if (!user.verification) user.verification = {};
      // A carrier suspended for anything other than its FMCSA record (insurance, fraud, trust
      // score, an admin decision, or no recorded reason) cannot restart verification to get out of it.
      const why = user.verification.suspensionReason;
      if (user.verification.status === 'suspended' && why !== 'fmcsa_authority' && why !== 'fmcsa_unconfirmed') {
        return res.status(409).json({ error: 'Your account is suspended for a reason an FMCSA check cannot clear. Contact support.' });
      }
      // No FMCSA key: keep the numbers and leave the carrier 'pending', which the admin Operations Desk lists for manual review.
      if (!process.env.FMCSA_API_KEY) {
        if (['verified', 'rejected', 'suspended'].includes(user.verification.status)) {
          return res.status(409).json({ error: 'Your account has already been reviewed. Contact us to change your details.' });
        }
        user.verification.status = 'pending';
        // Typed numbers are unconfirmed: they go in the self-declared top-level fields, never verification.*.
        if (mcNumber) user.mcNumber = fmcsaService.normalizeMc(mcNumber);
        if (dotNumber) user.dotNumber = fmcsaService.normalizeDot(dotNumber);
        await user.save();
        return res.json({
          message: 'Automatic FMCSA checks are not switched on yet. Our team will review your details and verify your account by hand. You will get a notification when it is done.',
          status: 'pending',
          manualReview: true,
        });
      }
      user.verification.status = 'pending';
      await user.save();

      // Run FMCSA lookup asynchronously — respond immediately with pending
      fmcsaService.runFullVerification(user, mcNumber, dotNumber).catch((err) =>
        console.error('Async FMCSA error:', err.message)
      );

      res.json({
        message: 'Verification started. Results will appear within a few seconds.',
        status: 'pending',
      });
    } catch (err) {
      console.error('Carrier verification start error:', err);
      res.status(500).json({ error: 'Failed to start verification' });
    }
  }
);

// ----------------------------------------
// GET /api/verification/carrier/status
// Get current verification status for the authenticated user
// ----------------------------------------
router.get('/carrier/status', auth, async (req, res) => {
  try {
    // Sub-accounts act for the owner's company, so report the OWNER's verification.
    const user = await User.findById(req.user.companyOwnerId || req.user.userId).select(
      'verification.status verification.fmcsaData verification.insurance verification.documentsOnFile verification.verifiedAt mcNumber dotNumber'
    );
    if (!user) return res.status(404).json({ error: 'User not found' });

    const v = user.verification ? user.verification.toObject() : { status: 'unverified' };
    // A real FMCSA lookup stores the federal DOT number; a hand approval never does.
    v.fmcsaChecked = !!v.fmcsaData?.dotNumber;
    v.fmcsaOff = !process.env.FMCSA_API_KEY;
    v.mcNumber = user.mcNumber || '';
    v.dotNumber = user.dotNumber || '';
    // No FMCSA key: a pending carrier is waiting for a person, not for a lookup.
    if (v.status === 'pending' && !process.env.FMCSA_API_KEY) v.manualReview = true;
    res.json(v);
  } catch (err) {
    console.error('Get verification status error:', err);
    res.status(500).json({ error: 'Failed to fetch verification status' });
  }
});

// ----------------------------------------
// POST /api/verification/carrier/documents
// Upload a verification document (W-9, COI, etc.)
// ----------------------------------------
router.post('/carrier/documents', auth, docUpload.single('file'), expiresAtOk, validate, async (req, res) => {
  try {
    if (req.user.role !== 'carrier') {
      return res.status(403).json({ error: 'Only carriers can upload verification documents' });
    }
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

    const { docType, expiresAt } = req.body;
    const allowedTypes = ['w9', 'coi', 'authority_letter', 'equipment_list', 'business_license'];
    if (!allowedTypes.includes(docType)) {
      return res.status(400).json({ error: 'Invalid document type' });
    }

    const user = await User.findById(req.user.userId);
    if (!user) return res.status(404).json({ error: 'User not found' });

    if (!user.verification) user.verification = { status: 'unverified', documentsOnFile: [] };
    if (!user.verification.documentsOnFile) user.verification.documentsOnFile = [];

    // Remove existing doc of same type
    const oldFile = user.verification.documentsOnFile.find((d) => d.docType === docType)?.filename;
    user.verification.documentsOnFile = user.verification.documentsOnFile.filter(
      (d) => d.docType !== docType
    );

    user.verification.documentsOnFile.push({
      docType,
      filename: req.file.filename,
      uploadedAt: new Date(),
      verified: false,
      expiresAt: expiresAt ? new Date(expiresAt) : undefined,
    });

    await user.save();
    removeOldDoc(oldFile);
    res.json({ message: 'Document uploaded successfully', docType, filename: req.file.filename });
  } catch (err) {
    console.error('Document upload error:', err);
    res.status(500).json({ error: 'Failed to upload document' });
  }
});

// ----------------------------------------
// GET /api/verification/trust-score
// Get own trust score with breakdown
// ----------------------------------------
router.get('/trust-score', auth, async (req, res) => {
  try {
    const breakdown = await trustScoreService.getScoreBreakdown(req.user.companyOwnerId || req.user.userId, { includeHistory: true }); // own company only
    res.json(breakdown);
  } catch (err) {
    console.error('Get trust score error:', err);
    res.status(500).json({ error: 'Failed to fetch trust score' });
  }
});

// ----------------------------------------
// GET /api/verification/trust-score/:userId
// Get another user's public trust score
// ----------------------------------------
router.get('/trust-score/:userId', auth, async (req, res) => {
  try {
    const user = await User.findById(req.params.userId).select(
      'name role ' + trustScoreService.PUBLIC_TRUST_SELECT + ' verification.status createdAt'
    );
    if (!user) return res.status(404).json({ error: 'User not found' });

    const ts = user.trustScore || {};
    res.json({
      name: user.name,
      role: user.role,
      score: ts.score ?? 50,
      onTimeRate: ts.onTimeRate ?? 100,
      totalLoadsCompleted: ts.totalLoadsCompleted ?? 0,
      verificationStatus: user.verification?.status || 'unverified',
      memberSince: user.createdAt,
    });
  } catch (err) {
    console.error('Get public trust score error:', err);
    res.status(500).json({ error: 'Failed to fetch trust score' });
  }
});

// ========================================================================
//  SHIPPER VERIFICATION — Multi-step process
//
//  Step 1: Email domain check (auto on first call)
//  Step 2: Add payment method (Stripe customer + card/bank)
//  Step 3: Submit EIN + business details
//  Step 4: Upload supporting documents (optional, boosts trust)
//  Step 5: Admin review → verified status
//
//  Until Step 2 complete: shipper CANNOT post loads.
// ========================================================================

const shipperVerifService = require('../services/shipperVerificationService');

// GET /api/verification/shipper/status — full verification status + level
router.get('/shipper/status', auth, async (req, res) => {
  try {
    if (req.user.role !== 'shipper') {
      return res.status(403).json({ error: 'Only shippers' });
    }
    const user = await User.findById(req.user.companyOwnerId || req.user.userId); // owner's status for sub-accounts
    if (!user) return res.status(404).json({ error: 'User not found' });

    const assessment = shipperVerifService.assessVerificationLevel(user);
    res.json({
      ...assessment,
      paymentMethodRequired: shipperVerifService.paymentMethodRequired(),
      shipperVerification: {
        status: user.shipperVerification?.status || 'unverified',
        emailDomain: user.shipperVerification?.emailDomain,
        isFreeEmail: user.shipperVerification?.isFreeEmail,
        paymentMethodVerified: user.shipperVerification?.paymentMethodVerified || false,
        paymentMethodLast4: user.shipperVerification?.paymentMethodLast4,
        einVerified: user.shipperVerification?.einVerified || false,
        ein: user.shipperVerification?.ein,
        businessName: user.shipperVerification?.businessName,
        businessType: user.shipperVerification?.businessType,
        documentsOnFile: user.shipperVerification?.documentsOnFile || [],
      },
    });
  } catch (err) {
    console.error('Shipper verification status error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/verification/shipper/email-check — Step 1: auto email domain check
router.post('/shipper/email-check', auth, async (req, res) => {
  try {
    if (req.user.role !== 'shipper') return res.status(403).json({ error: 'Only shippers' });
    const result = await shipperVerifService.runEmailDomainCheck(req.user.userId);
    res.json({
      message: result.isFreeEmail
        ? 'Free email detected. Using a business email increases trust with carriers.'
        : 'Business email domain verified.',
      ...result,
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to check email domain' });
  }
});

// POST /api/verification/shipper/ein — Step 3: submit EIN + business details
router.post(
  '/shipper/ein',
  auth,
  [
    body('ein').trim().notEmpty().withMessage('EIN is required'),
    body('businessName').optional().trim(),
    body('stateOfIncorporation').optional().trim(),
    body('businessType').optional({ values: 'falsy' }).isIn(['llc', 'corporation', 'sole_proprietor', 'partnership', 'other']),
  ],
  validate,
  async (req, res) => {
    try {
      if (req.user.role !== 'shipper') return res.status(403).json({ error: 'Only shippers' });

      const { ein, businessName, stateOfIncorporation, businessType } = req.body;
      const result = await shipperVerifService.submitEIN(
        req.user.userId, ein, businessName, stateOfIncorporation, businessType
      );

      if (!result.success) {
        return res.status(400).json({ error: result.error });
      }

      res.json({ message: 'EIN validated and business identity recorded.', maskedEIN: result.masked });
    } catch (err) {
      console.error('EIN submission error:', err);
      res.status(500).json({ error: 'Failed to submit EIN' });
    }
  }
);

// POST /api/verification/shipper/payment-method — Step 2: record payment method
router.post('/shipper/payment-method', auth, async (req, res) => {
  try {
    if (req.user.role !== 'shipper') return res.status(403).json({ error: 'Only shippers' });

    const { stripeCustomerId, last4, type } = req.body;
    if (!stripeCustomerId || !last4) {
      return res.status(400).json({ error: 'stripeCustomerId and last4 are required' });
    }

    const result = await shipperVerifService.recordPaymentMethod(
      req.user.userId, stripeCustomerId, last4, type || 'card'
    );

    res.json({ message: 'Payment method verified. You can now post loads.', ...result });
  } catch (err) {
    res.status(500).json({ error: 'Failed to record payment method' });
  }
});

// POST /api/verification/shipper/documents — Step 4: upload business documents
router.post('/shipper/documents', auth, docUpload.single('file'), async (req, res) => {
  try {
    if (req.user.role !== 'shipper') return res.status(403).json({ error: 'Only shippers' });
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

    const { docType } = req.body;
    const allowed = ['business_license', 'tax_certificate', 'insurance_coi', 'bank_letter'];
    if (!allowed.includes(docType)) {
      return res.status(400).json({ error: `Invalid document type. Allowed: ${allowed.join(', ')}` });
    }

    const user = await User.findById(req.user.userId);
    if (!user) return res.status(404).json({ error: 'User not found' });

    if (!user.shipperVerification) user.shipperVerification = {};
    if (!user.shipperVerification.documentsOnFile) user.shipperVerification.documentsOnFile = [];

    // Replace existing doc of same type
    const oldFile = user.shipperVerification.documentsOnFile.find((d) => d.docType === docType)?.filename;
    user.shipperVerification.documentsOnFile = user.shipperVerification.documentsOnFile.filter(
      d => d.docType !== docType
    );
    user.shipperVerification.documentsOnFile.push({
      docType,
      filename: req.file.filename,
      uploadedAt: new Date(),
      verified: false,
    });

    await user.save();
    removeOldDoc(oldFile);
    res.json({ message: 'Document uploaded', docType, filename: req.file.filename });
  } catch (err) {
    res.status(500).json({ error: 'Failed to upload document' });
  }
});

// PUT /api/verification/shipper/admin-review/:userId — Admin verifies/rejects shipper
router.put('/shipper/admin-review/:userId', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });

    const { action, note } = req.body; // action: 'verify' | 'reject'
    if (!['verify', 'reject'].includes(action)) {
      return res.status(400).json({ error: 'action must be verify or reject' });
    }

    const user = await User.findById(req.params.userId);
    if (!user) return res.status(404).json({ error: 'User not found' });
    if (user.role !== 'shipper') return res.status(400).json({ error: 'User is not a shipper' });

    if (!user.shipperVerification) user.shipperVerification = {};

    if (action === 'verify') {
      user.shipperVerification.status = 'verified';
      user.shipperVerification.verifiedAt = new Date();
      user.shipperVerification.verifiedBy = req.user.userId;
      user.shipperVerification.firstLoadEscrowRequired = false; // trusted shipper
    } else {
      user.shipperVerification.status = 'rejected';
      user.shipperVerification.rejectedAt = new Date();
      user.shipperVerification.rejectionNote = note || '';
    }

    await user.save();

    const { notifyUserSafe } = require('../utils/notifyUser');
    notifyUserSafe(user._id, {
      type: action === 'verify' ? 'shipper_verified' : 'shipper_rejected',
      title: action === 'verify' ? 'Account Verified' : 'Verification Rejected',
      body: action === 'verify'
        ? 'Your shipper account has been verified. Full platform access is now available.'
        : `Your verification was rejected: ${note || 'Contact support for details.'}`,
      link: '/dashboard/shipper/profile',
    });

    res.json({ message: `Shipper ${action === 'verify' ? 'verified' : 'rejected'}`, userId: user._id });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

// ----------------------------------------
// PUT /api/verification/admin/override/:userId
// Admin manually sets verification status
// ----------------------------------------
router.put('/admin/override/:userId', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Admin only' });
    }
    const { status } = req.body;
    const allowed = ['unverified', 'pending', 'verified', 'suspended', 'rejected'];
    if (!allowed.includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }

    const user = await User.findById(req.params.userId);
    if (!user) return res.status(404).json({ error: 'User not found' });

    if (!user.verification) user.verification = {};
    user.verification.status = status;
    if (status === 'verified') user.verification.verifiedAt = new Date();
    // An admin decision replaces whatever suspended the account: the old reason must not block or re-suspend later.
    user.verification.suspensionReason = status === 'suspended' ? 'admin' : null;
    await user.save();

    // Tell the carrier the outcome (non-fatal; other statuses stay silent).
    if (user.role === 'carrier' && ['verified', 'rejected', 'suspended'].includes(status)) {
      const { notifyUserSafe } = require('../utils/notifyUser');
      const noTruck = !user.fleet || user.fleet.length === 0;
      await notifyUserSafe(user._id, {
        type: status === 'verified' ? 'carrier_verified' : 'carrier_rejected',
        title: { verified: 'Your account is verified', rejected: 'Verification not approved', suspended: 'Account suspended' }[status],
        body: { verified: noTruck ? 'Our team has verified your carrier details. You can accept loads once a truck is in your fleet.' : 'Our team has verified your carrier details. You can now accept loads.',
          rejected: 'Our team could not verify your carrier details. Contact us for help.',
          suspended: 'Your account has been suspended. Contact us for help.' }[status],
        link: '/dashboard/carrier/loads',
      });
    }

    res.json({ message: `Verification status set to ${status}`, userId: user._id, status });
  } catch (err) {
    console.error('Admin override error:', err);
    res.status(500).json({ error: 'Failed to override verification' });
  }
});

// ── Admin: verify/reject a specific document (carrier or shipper) ────────────
router.put('/admin/document-review/:userId', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });

    const { docType, action } = req.body; // action: 'verify' | 'reject'
    if (!['verify', 'reject'].includes(action)) {
      return res.status(400).json({ error: 'action must be verify or reject' });
    }

    const user = await User.findById(req.params.userId);
    if (!user) return res.status(404).json({ error: 'User not found' });

    // Check carrier docs
    let found = false;
    if (user.verification?.documentsOnFile) {
      const doc = user.verification.documentsOnFile.find(d => d.docType === docType);
      if (doc) {
        doc.verified = action === 'verify';
        found = true;
      }
    }

    // Check shipper docs
    if (!found && user.shipperVerification?.documentsOnFile) {
      const doc = user.shipperVerification.documentsOnFile.find(d => d.docType === docType);
      if (doc) {
        doc.verified = action === 'verify';
        found = true;
      }
    }

    if (!found) return res.status(404).json({ error: `Document type "${docType}" not found on file` });

    await user.save();

    const { notifyUserSafe } = require('../utils/notifyUser');
    notifyUserSafe(user._id, {
      type: action === 'verify' ? 'document_verified' : 'document_rejected',
      title: action === 'verify' ? 'Document Verified' : 'Document Rejected',
      body: `Your ${docType.replace(/_/g, ' ')} has been ${action === 'verify' ? 'verified' : 'rejected'} by admin.`,
      link: user.role === 'carrier' ? '/dashboard/carrier/verification' : '/dashboard/shipper/verification',
    });

    res.json({ message: `Document ${docType} ${action === 'verify' ? 'verified' : 'rejected'}` });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

// ── Admin: list all pending verifications (both roles) ──────────────────────
router.get('/admin/pending', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });

    const { role } = req.query;
    const filter = {};

    if (role === 'carrier') {
      filter['verification.status'] = 'pending';
    } else if (role === 'shipper') {
      filter['shipperVerification.status'] = 'pending';
    } else {
      filter.$or = [
        { 'verification.status': 'pending' },
        { 'shipperVerification.status': 'pending' },
      ];
    }

    const users = await User.find(filter)
      .select('name email role companyName mcNumber dotNumber verification.status verification.documentsOnFile shipperVerification createdAt')
      .sort({ createdAt: -1 })
      .limit(50);

    res.json(users);
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;
