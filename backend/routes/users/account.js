// Signing up, signing in, passwords, two-step sign-in and phone push tokens.
const express = require("express");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const { body } = require("express-validator");
const User = require("../../models/User");
const auth = require("../../middlewares/authMiddleware");
const validate = require("../../middlewares/validate");
const { authLimiter } = require("../../middlewares/rateLimiter");
const Company = require('../../models/Company');
const { isReservedName } = require('../../utils/reservedNames');
const companyNormalize = require('../../utils/companyNormalize');
const crypto = require('crypto');
const { siteUrl } = require('../../utils/siteUrl');
const { sendEmail, emailConfigured } = require('../../services/emailService');
const mfaService = require('../../services/mfaService');
const { setFileCookie } = require('../../middlewares/fileAccess');

const router = express.Router();

// ----------------------
// 1) Signup Route

const signupValidation = [
  body("name").trim().notEmpty().withMessage("Name is required").custom((v) => !isReservedName(v)).withMessage("That name is reserved"),
  body("email").isEmail().normalizeEmail().withMessage("Valid email is required"),
  body("password")
    .isLength({ min: 8 }).withMessage("Password must be at least 8 characters")
    .matches(/[A-Z]/).withMessage("Password must contain at least one uppercase letter")
    .matches(/[a-z]/).withMessage("Password must contain at least one lowercase letter")
    .matches(/[0-9]/).withMessage("Password must contain at least one number")
    .matches(/[!@#$%^&*(),.?":{}|<>]/).withMessage("Password must contain at least one special character"),
  // Never "admin": an admin account is made by an existing admin (adminRoutes), not by signing up.
  body("role").isIn(["carrier", "shipper"]).withMessage("Role must be carrier or shipper"),
  body("companyName")
    .if(body("role").isIn(["carrier", "shipper"]))
    .trim()
    .notEmpty()
    .withMessage("Company name is required for carriers and shippers")
    .custom((v) => !isReservedName(v)).withMessage("That company name is reserved"),
];

router.post("/signup", authLimiter, signupValidation, validate, async (req, res) => {
  try {
    const { name, email, password, role, companyName, tosAccepted } = req.body;

    // 1. Input validation
    if (!name || !email || !password || !role) {
      return res.status(400).json({ error: "Missing required fields" });
    }
    if ((role === "carrier" || role === "shipper") && !companyName) {
      return res.status(400).json({ error: "Company Name is required" });
    }

    // 2. Check for existing user by email
    const existingUser = await User.findOne({ email });
    if (existingUser) {
      return res.status(400).json({ error: "User already exists with this email" });
    }

    // 3. Normalize company name, handle company upsert
    let company = null;
    let companyId = null;
    if ((role === "carrier" || role === "shipper") && companyName) {
      const normName = companyNormalize(companyName);
      if (!normName) return res.status(400).json({ error: "Invalid company name" });

      company = await Company.findOneAndUpdate(
        { normalized: normName },
        {
          $setOnInsert: {
            name: companyName,
            normalized: normName,
            type: role,
            status: "active"
          }
        },
        { upsert: true, new: true }
      );
      companyId = company._id;
    }

    // 4. Hash password
    const hashedPassword = await bcrypt.hash(password, 10);

    // 5. Create and save user (linked to company if set)
    const ipAddress = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip;
    const newUser = new User({
      name,
      email,
      password: hashedPassword,
      role,
      companyName: companyName || undefined,
      companyId: companyId || undefined,
      ...(tosAccepted ? {
        tosAccepted: true,
        tosAcceptedAt: new Date(),
        tosVersion: '1.0',
        tosIpAddress: ipAddress,
      } : {}),
    });
    await newUser.save();

    // 5b. Generate email verification token
    const verificationToken = crypto.randomBytes(32).toString('hex');
    newUser.emailVerificationToken = verificationToken;
    newUser.emailVerified = false;
    await newUser.save();

    // 5c. Send verification email (non-blocking)
    const verifyUrl = `${siteUrl()}/verify-email?token=${verificationToken}&email=${encodeURIComponent(email)}`;
    try {
      const nodemailer = require('nodemailer');
      const transporter = nodemailer.createTransport({
        service: 'Gmail',
        auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASS },
      });
      await transporter.sendMail({
        from: process.env.EMAIL_USER,
        to: email,
        subject: 'Verify your FreightConnect email',
        html: `<h2>Welcome to FreightConnect!</h2><p>Click the link below to verify your email:</p><p><a href="${verifyUrl}">Verify Email</a></p><p>This link expires in 24 hours.</p>`,
      });
    } catch (emailErr) {
      console.error('[Signup] Email send failed (non-fatal):', emailErr.message);
    }

    // 6. Respond
    return res.status(201).json({
      message: "User created successfully",
      user: {
        _id: newUser._id,
        name: newUser.name,
        email: newUser.email,
        role: newUser.role,
        companyName: newUser.companyName,
        companyId: newUser.companyId
      }
    });
  } catch (err) {
    console.error("Error in /signup:", err);
    if (err.code === 11000) {
      return res.status(400).json({ error: "A company with this normalized name already exists." });
    }
    return res.status(500).json({ error: "Server error" });
  }
});
// ----------------------
// 1b) Email Verification
// ----------------------
router.get('/verify-email', async (req, res) => {
  try {
    const { token, email } = req.query;
    if (!token || !email) return res.status(400).json({ error: 'Missing token or email' });

    const user = await User.findOne({ email, emailVerificationToken: token });
    if (!user) return res.status(400).json({ error: 'Invalid or expired verification link' });

    user.emailVerified = true;
    user.emailVerificationToken = undefined;
    await user.save();

    res.json({ success: true, message: 'Email verified successfully' });
  } catch (err) {
    console.error('[VerifyEmail] Error:', err.message);
    res.status(500).json({ error: 'Verification failed' });
  }
});

// ----------------------
// 1c) Forgot Password
// ----------------------
router.post('/forgot-password', authLimiter, async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ error: 'Email is required' });

    // No email service: answer the same for every address, without touching the database.
    if (!emailConfigured()) return res.json({ emailAvailable: false, message: 'Password reset by email is not available yet.' });

    const user = await User.findOne({ email });
    if (user) {
      const token = crypto.randomBytes(32).toString('hex');
      user.set('passwordResetToken', token);
      user.set('passwordResetExpires', new Date(Date.now() + 3600000)); // 1 hour
      await user.save();

      const resetUrl = `${siteUrl()}/reset-password?token=${token}&email=${encodeURIComponent(email)}`;
      try {
        await sendEmail({
          to: email,
          subject: 'Reset your FreightConnect password',
          html: `<h2>Password Reset</h2><p>You requested a password reset. Click the link below to set a new password:</p><p><a href="${resetUrl}">Reset Password</a></p><p>This link expires in 1 hour. If you did not request this, you can safely ignore this email.</p>`,
        });
      } catch (emailErr) {
        console.error('[ForgotPassword] Email send failed (non-fatal):', emailErr.message);
      }
    }

    // Always return the same response to prevent email enumeration
    return res.json({ message: 'If an account exists, a reset link has been sent.' });
  } catch (err) {
    console.error('[ForgotPassword] Error:', err.message);
    return res.status(500).json({ error: 'Server error' });
  }
});

// ----------------------
// 1d) Reset Password
// ----------------------
const resetPasswordValidation = [
  body('email').isEmail().normalizeEmail().withMessage('Valid email is required'),
  body('token').notEmpty().withMessage('Reset token is required'),
  body('password')
    .isLength({ min: 8 }).withMessage('Password must be at least 8 characters')
    .matches(/[A-Z]/).withMessage('Password must contain at least one uppercase letter')
    .matches(/[a-z]/).withMessage('Password must contain at least one lowercase letter')
    .matches(/[0-9]/).withMessage('Password must contain at least one number')
    .matches(/[!@#$%^&*(),.?":{}|<>]/).withMessage('Password must contain at least one special character'),
];

router.post('/reset-password', authLimiter, resetPasswordValidation, validate, async (req, res) => {
  try {
    const { email, token, password } = req.body;

    const user = await User.findOne({
      email,
      passwordResetToken: token,
      passwordResetExpires: { $gt: new Date() },
    });
    if (!user) {
      return res.status(400).json({ error: 'Invalid or expired reset link' });
    }

    user.password = await bcrypt.hash(password, 10);
    user.set('passwordResetToken', undefined);
    user.set('passwordResetExpires', undefined);
    await user.save();

    return res.json({ success: true, message: 'Password reset successfully' });
  } catch (err) {
    console.error('[ResetPassword] Error:', err.message);
    return res.status(500).json({ error: 'Server error' });
  }
});

// ----------------------
// Change password (authenticated) — used for the forced first-login change and
// self-service changes. Clears mustChangePassword on success.
// ----------------------
const changePasswordValidation = [
  body('currentPassword').notEmpty().withMessage('Current password is required'),
  body('newPassword').isLength({ min: 8 }).withMessage('New password must be at least 8 characters'),
];

router.post('/change-password', auth, changePasswordValidation, validate, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    const user = await User.findById(req.user.userId).select('+password');
    if (!user) return res.status(404).json({ error: 'User not found' });

    const isMatch = await bcrypt.compare(currentPassword, user.password);
    if (!isMatch) return res.status(400).json({ error: 'Current password is incorrect' });

    if (currentPassword === newPassword) {
      return res.status(400).json({ error: 'New password must be different from the current password' });
    }

    user.password = await bcrypt.hash(newPassword, 10);
    user.mustChangePassword = false;
    await user.save();
    auth.invalidateActive(user._id); // lift the temporary-password block immediately

    return res.json({ success: true, message: 'Password changed successfully' });
  } catch (err) {
    console.error('[ChangePassword] Error:', err.message);
    return res.status(500).json({ error: 'Server error' });
  }
});

// ----------------------
// 2) Login Route
// ----------------------
const loginValidation = [
  body("email").isEmail().normalizeEmail().withMessage("Valid email is required"),
  body("password").notEmpty().withMessage("Password is required"),
];

// Every session token carries the same claims, always taken from the user record.
function signSessionToken(user) {
  return jwt.sign(
    {
      userId: user._id,
      role: user.role,
      companyRole: user.companyRole || 'owner',
      // The company this session acts for (owner id).
      companyOwnerId: String(user.parentAccountId || user._id),
    },
    process.env.JWT_SECRET,
    { expiresIn: '1d' }
  );
}

router.post("/login", authLimiter, loginValidation, validate, async (req, res) => {
  const { email, password, mfaToken } = req.body;
  try {
    // Re-query mfa.secret too (select:false on both password and mfa.secret)
    const user = await User.findOne({ email }).select('+password +mfa.secret');
    if (!user) {
      return res.status(401).json({ error: "Invalid email or password" });
    }

    const isMatch = await bcrypt.compare(password, user.password);

    if (!isMatch) {
      return res.status(401).json({ error: "Invalid email or password" });
    }

    // Deactivated sub-accounts cannot log in.
    if (user.active === false) {
      return res.status(403).json({ error: 'This account has been deactivated. Contact your company administrator.' });
    }

    // ── MFA enforcement ──────────────────────────────────────────
    if (user.mfa && user.mfa.enabled) {
      // No code provided yet — tell the client to prompt for it (do NOT issue JWT)
      if (!mfaToken) {
        return res.status(200).json({ mfaRequired: true });
      }
      let mfaValid = false;
      try {
        mfaValid = mfaService.verifyToken(user.mfa.secret, mfaToken);
      } catch (mfaErr) {
        // MFA library unavailable — treat as a server-side failure
        console.error('[Login] MFA verification error:', mfaErr.message);
        return res.status(503).json({ error: 'MFA not available' });
      }
      if (!mfaValid) {
        return res.status(401).json({ error: 'Invalid MFA code' });
      }
    }

    const token = signSessionToken(user);
    setFileCookie(res, { userId: user._id, role: user.role, companyOwnerId: user.parentAccountId || user._id, companyRole: user.companyRole });

    return res.json({
      token,
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
        role: user.role,
        companyRole: user.companyRole || 'owner',
        emailVerified: user.emailVerified !== false,
        mustChangePassword: user.mustChangePassword === true,
      },
    });
  } catch (error) {
    console.error("Error during login:", error);
    return res.status(500).json({ error: "Server error" });
  }
});

// ----------------------
// 2a) MFA — Setup / Enable / Disable
// ----------------------

// POST /api/users/mfa/setup — generate a secret (not enabled yet), return otpauthUrl + qr
router.post('/mfa/setup', auth, async (req, res) => {
  try {
    if (!mfaService.isAvailable()) {
      return res.status(503).json({ error: 'MFA not available' });
    }
    const user = await User.findById(req.user.userId).select('+mfa.secret');
    if (!user) return res.status(404).json({ error: 'User not found' });
    // A new secret would switch the protection off without a code. Turning it off needs a code (/mfa/disable).
    if (user.mfa?.enabled) return res.status(409).json({ error: 'Two-step sign-in is already on. Turn it off first to set it up again.' });

    const { base32, otpauthUrl } = mfaService.generateSecret(user.email);
    user.mfa.secret = base32;
    user.mfa.enabled = false; // not enabled until verified
    await user.save();

    const qr = await mfaService.qrDataUrl(otpauthUrl);
    return res.json({ otpauthUrl, qr });
  } catch (err) {
    console.error('[MFA setup] Error:', err.message);
    return res.status(500).json({ error: 'Failed to set up MFA' });
  }
});

// POST /api/users/mfa/enable — verify token, then enable MFA
router.post('/mfa/enable', auth, async (req, res) => {
  try {
    const { token } = req.body;
    if (!token) return res.status(400).json({ error: 'MFA token is required' });

    const user = await User.findById(req.user.userId).select('+mfa.secret');
    if (!user) return res.status(404).json({ error: 'User not found' });
    if (!user.mfa || !user.mfa.secret) {
      return res.status(400).json({ error: 'MFA not set up. Call /mfa/setup first.' });
    }

    let valid = false;
    try {
      valid = mfaService.verifyToken(user.mfa.secret, token);
    } catch (mfaErr) {
      return res.status(503).json({ error: 'MFA not available' });
    }
    if (!valid) return res.status(400).json({ error: 'Invalid MFA code' });

    user.mfa.enabled = true;
    user.mfa.verifiedAt = new Date();
    await user.save();

    return res.json({ success: true });
  } catch (err) {
    console.error('[MFA enable] Error:', err.message);
    return res.status(500).json({ error: 'Failed to enable MFA' });
  }
});

// POST /api/users/mfa/disable — verify token, then disable MFA + clear secret
router.post('/mfa/disable', auth, async (req, res) => {
  try {
    const { token } = req.body;
    if (!token) return res.status(400).json({ error: 'MFA token is required' });

    const user = await User.findById(req.user.userId).select('+mfa.secret');
    if (!user) return res.status(404).json({ error: 'User not found' });
    if (!user.mfa || !user.mfa.enabled || !user.mfa.secret) {
      return res.status(400).json({ error: 'MFA is not enabled' });
    }

    let valid = false;
    try {
      valid = mfaService.verifyToken(user.mfa.secret, token);
    } catch (mfaErr) {
      return res.status(503).json({ error: 'MFA not available' });
    }
    if (!valid) return res.status(400).json({ error: 'Invalid MFA code' });

    user.mfa.enabled = false;
    user.mfa.secret = null;
    user.mfa.verifiedAt = null;
    await user.save();

    return res.json({ success: true });
  } catch (err) {
    console.error('[MFA disable] Error:', err.message);
    return res.status(500).json({ error: 'Failed to disable MFA' });
  }
});

// ----------------------
// 2b) Refresh Token
// ----------------------
router.post('/refresh-token', auth, async (req, res) => {
  try {
    const user = await User.findById(req.user.userId);
    if (!user) return res.status(404).json({ error: 'User not found' });

    // Same claims as login: a refreshed sub-account token must keep its company
    // role and scope (it used to come back looking like an owner token).
    const token = signSessionToken(user);
    setFileCookie(res, { userId: user._id, role: user.role, companyOwnerId: user.parentAccountId || user._id, companyRole: user.companyRole });

    res.json({
      token,
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
        role: user.role,
      },
    });
  } catch (err) {
    console.error('[RefreshToken] Error:', err.message);
    res.status(500).json({ error: 'Failed to refresh token' });
  }
});

// ----------------------
// 3) WhoAmI Route
// ----------------------
router.get("/whoami", auth, (req, res) => {
  // Returns the user object from the auth middleware
  res.json({ user: req.user });
});

// POST /api/users/push-token — register an Expo push token for this device
router.post('/push-token', auth, async (req, res) => {
  try {
    const { token } = req.body;
    if (!token || typeof token !== 'string') return res.status(400).json({ error: 'token is required' });
    await User.updateOne({ _id: req.user.userId }, { $addToSet: { pushTokens: token } });
    res.json({ ok: true });
  } catch (err) {
    console.error('[push-token register] failed:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /api/users/push-token — unregister a token (on logout)
router.delete('/push-token', auth, async (req, res) => {
  try {
    const { token } = req.body;
    if (token) await User.updateOne({ _id: req.user.userId }, { $pull: { pushTokens: token } });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;
