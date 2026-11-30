/**
 * /api/payments: the screens' way into payments. The money logic lives in services/freightPayment.js
 * (the freight charge) and services/accessorialPayment.js (extra charges).
 *
 *   carrier  POST /connect/onboard, GET /connect/status   payout account with Stripe
 *   shipper  POST /fund-escrow/:loadId                    authorise the card hold for a booked load
 *   admin    POST /:paymentId/retry-payout, /factor-paid  unstick a payout; record a factor was paid
 *   anyone   GET /my, /invoice/:loadId, /price-breakdown
 *   Stripe   POST /webhook
 */
const express = require('express');
const router = express.Router();
const auth = require('../middlewares/authMiddleware');
const User = require('../models/User');
const Load = require('../models/Load');
const Payment = require('../models/Payment');
const Invoice = require('../models/Invoice');
const freightPayment = require('../services/freightPayment');
const getStripe = require('../services/stripeClient');
const { handleWebhookEvent } = require('../services/webhookHandler');
const { calculatePlatformFee, calculateCarrierPayout } = require('../services/paymentValidator');
const ledgerService = require('../services/ledgerService');


const { PLATFORM_FEE_PCT } = require('../config/fees'); // single source of truth (shared with tax layer)
const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:3000';

// Routes that cannot do anything without Stripe answer 503; the handler finds the client on req.stripe.
function stripeRequired(req, res, next) {
  req.stripe = getStripe();
  if (!req.stripe) return res.status(503).json({ error: 'Payment system not configured. Set STRIPE_SECRET_KEY.' });
  next();
}

// ────────────────────────────────────────────────────────────────────────────
// POST /api/payments/connect/onboard — carrier starts Stripe Connect onboarding
// ────────────────────────────────────────────────────────────────────────────
router.post('/connect/onboard', auth, stripeRequired, async (req, res) => {
  try {
    if (req.user.role !== 'carrier') return res.status(403).json({ error: 'Carriers only' });

    const user = await User.findById(req.user.userId);
    let accountId = user.stripe?.connectAccountId;

    if (!accountId) {
      const account = await req.stripe.accounts.create({
        type: 'express',
        email: user.email,
        capabilities: { transfers: { requested: true } },
        business_type: 'company',
        metadata: { userId: user._id.toString() },
      });
      accountId = account.id;
      await User.findByIdAndUpdate(user._id, { 'stripe.connectAccountId': accountId });
    }

    const accountLink = await req.stripe.accountLinks.create({
      account: accountId,
      refresh_url: `${FRONTEND_URL}/dashboard/carrier/payments?onboard=refresh`,
      return_url:  `${FRONTEND_URL}/dashboard/carrier/payments?onboard=success`,
      type: 'account_onboarding',
    });

    res.json({ url: accountLink.url });
  } catch (err) {
    console.error('Connect onboard error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ────────────────────────────────────────────────────────────────────────────
// GET /api/payments/connect/status — carrier checks their Connect account status
// ────────────────────────────────────────────────────────────────────────────
router.get('/connect/status', auth, stripeRequired, async (req, res) => {
  try {
    if (req.user.role !== 'carrier') return res.status(403).json({ error: 'Carriers only' });
    const user = await User.findById(req.user.userId);
    if (!user.stripe?.connectAccountId) {
      return res.json({ connected: false, payoutsEnabled: false });
    }
    const account = await req.stripe.accounts.retrieve(user.stripe.connectAccountId);
    const payoutsEnabled = account.payouts_enabled;
    // Keep DB in sync
    await User.findByIdAndUpdate(user._id, {
      'stripe.connectPayoutsEnabled': payoutsEnabled,
      'stripe.connectOnboardingDone': account.details_submitted,
    });
    res.json({
      connected: true,
      payoutsEnabled,
      detailsSubmitted: account.details_submitted,
      chargesEnabled: account.charges_enabled,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ────────────────────────────────────────────────────────────────────────────
// POST /api/payments/fund-escrow/:loadId — shipper authorizes the escrow hold
// (creates or reuses a manual-capture PaymentIntent and returns a clientSecret
//  for the shipper to confirm via Stripe Elements on the client).
// ────────────────────────────────────────────────────────────────────────────
router.post('/fund-escrow/:loadId', auth, async (req, res) => {
  try {
    if (req.user.role !== 'shipper') return res.status(403).json({ error: 'Shippers only' });

    const load = await Load.findById(req.params.loadId);
    if (!load) return res.status(404).json({ error: 'Load not found' });
    if (load.postedBy.toString() !== (req.user.companyOwnerId || req.user.userId)) return res.status(403).json({ error: 'Forbidden' });
    if (load.status !== 'accepted') return res.status(409).json({ error: 'Load must be accepted before funding' });

    // Record the shipper's mandate authorizing later off-session accessorial
    // charges (detention/lumper). Required before any Path B collection.
    if (req.body && req.body.mandateAccepted) {
      // On the company owner: that is whose saved card the later charges use.
      await User.findByIdAndUpdate(req.user.companyOwnerId || req.user.userId, {
        'stripe.accessorialMandate': { acceptedAt: new Date(), version: 'v1', ip: req.ip || null },
      });
    }

    const result = await freightPayment.createHold(load._id);

    if (result.error) {
      // Stripe not configured → surface a clear 503; other helper errors → 502
      if (/not configured/i.test(result.error)) {
        return res.status(503).json({ error: 'Payment system not configured' });
      }
      return res.status(502).json({ error: result.error });
    }

    res.json({
      clientSecret: result.clientSecret,
      paymentIntentId: result.paymentIntentId,
      alreadyFunded: result.funded === true,
      publishableKey: process.env.STRIPE_PUBLISHABLE_KEY || process.env.REACT_APP_STRIPE_PUBLIC_KEY || null,
    });
  } catch (err) {
    console.error('[payments] fund-escrow failed:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

// ────────────────────────────────────────────────────────────────────────────
// POST /api/payments/:paymentId/retry-payout — admin sends a carrier payout that was captured but never went out.
// ────────────────────────────────────────────────────────────────────────────
router.post('/:paymentId/retry-payout', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Forbidden' });
    if (!/^[a-f0-9]{24}$/i.test(req.params.paymentId)) return res.status(400).json({ error: 'Invalid payment id' });
    const r = await freightPayment.payoutCaptured(req.params.paymentId);
    if (r.ok) return res.json({ success: true, transferId: r.transferId, payoutCents: r.payoutCents });
    const why = {
      stripe_unavailable: [503, 'Payment system not configured'],
      not_found: [404, 'Payment not found'],
      not_payable: [409, 'This payment is not waiting for a payout.'],
      no_charge: [409, 'No charge is recorded for this payment, so it has to be sent from Stripe by hand.'],
      nothing_to_pay: [409, 'There is nothing to pay out on this payment.'],
      held_for_factoring: [409, `Held: ${r.error}. Pay the factoring company, not the carrier.`],
      no_payout_account: [409, 'The carrier has not finished payout setup.'],
      stripe_error: [502, `The payment provider refused the payout: ${r.error}`],
    }[r.code] || [500, 'Server error'];
    return res.status(why[0]).json({ error: why[1], code: r.code });
  } catch (err) {
    console.error('[payments] retry-payout failed:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

// ────────────────────────────────────────────────────────────────────────────
// POST /api/payments/:paymentId/factor-paid — admin records that a payout owed to a factoring company
// was paid outside the app (cheque / bank transfer). Moves no money; closes the case with a reference.
// ────────────────────────────────────────────────────────────────────────────
router.post('/:paymentId/factor-paid', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Forbidden' });
    if (!/^[a-f0-9]{24}$/i.test(req.params.paymentId)) return res.status(400).json({ error: 'Invalid payment id' });
    const reference = typeof (req.body && req.body.reference) === 'string' ? req.body.reference.trim() : '';
    if (reference.length < 3 || reference.length > 120) return res.status(400).json({ error: 'Enter the cheque or transfer reference (3 to 120 characters).' });

    const payment = await Payment.findOneAndUpdate(
      { _id: req.params.paymentId, status: 'captured', payoutRoute: 'factor' },
      { $set: { status: 'released', releasedAt: new Date(), factorPaidAt: new Date(), factorPaidRef: reference, factorPaidBy: req.user.userId } },
      { new: true },
    );
    if (!payment) return res.status(409).json({ error: 'This payment is not waiting on a factoring company.' });
    try {
      await ledgerService.record({
        transactionId: `factor_paid_${payment._id}`,
        loadId: String(payment.loadId),
        entryType: 'factor_paid',
        amountCents: payment.carrierPayoutCents,
        debitAccount: 'factor_payable',
        creditAccount: 'escrow_holding',
        description: `Factoring company paid outside the app for Load ${payment.loadId} (ref ${reference})`,
        stripeRef: null,
      });
    } catch (e) { console.error('[payments] factor-paid ledger failed:', e.message); }
    res.json({ success: true });
  } catch (err) {
    console.error('[payments] factor-paid failed:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

// ────────────────────────────────────────────────────────────────────────────
// GET /api/payments/price-breakdown?amountCents= — the same numbers for shipper and carrier: what the shipper pays,
// the platform fee, what the carrier receives. Pure arithmetic from the fee rule (no load or account data).
// ────────────────────────────────────────────────────────────────────────────
router.get('/price-breakdown', auth, (req, res) => {
  const amountCents = Number(req.query.amountCents);
  if (!Number.isInteger(amountCents) || amountCents <= 0 || amountCents > 100000000) {
    return res.status(400).json({ error: 'amountCents must be a whole number of cents.' });
  }
  res.json({
    shipperPaysCents: amountCents,
    platformFeeCents: calculatePlatformFee(amountCents),
    carrierReceivesCents: calculateCarrierPayout(amountCents),
    feePercent: Math.round(PLATFORM_FEE_PCT * 10000) / 100,
    feePaidBy: 'carrier',
    paymentsOn: !!getStripe(),
  });
});

// ────────────────────────────────────────────────────────────────────────────
// GET /api/payments/my — paginated payment history for current user
// ────────────────────────────────────────────────────────────────────────────
router.get('/my', auth, async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
    // Company-scoped: payments are stamped with the owner id, so a dispatcher/driver
    // sub-account sees the company's payments.
    const scopeId = req.user.companyOwnerId || req.user.userId;
    const filter = req.user.role === 'shipper'
      ? { shipperId: scopeId }
      : req.user.role === 'carrier'
      ? { carrierId: scopeId }
      : {};

    const [payments, total] = await Promise.all([
      Payment.find(filter)
        .populate('loadId', 'title origin destination')
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit),
      Payment.countDocuments(filter),
    ]);

    res.json({ payments, total, page, pages: Math.ceil(total / limit) });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch payments' });
  }
});

// ────────────────────────────────────────────────────────────────────────────
// GET /api/payments/invoice/:loadId — get invoice for a load
// ────────────────────────────────────────────────────────────────────────────
router.get('/invoice/:loadId', auth, async (req, res) => {
  try {
    const invoice = await Invoice.findOne({ loadId: req.params.loadId })
      .populate('shipperId', 'name companyName')
      .populate('carrierId', 'name companyName');
    // No invoice yet is a normal state (pre-payment) — return 200 null so the
    // UI's routine probe doesn't spam the browser console with 404 errors.
    if (!invoice) return res.json(null);

    // Only the shipper company, carrier company, or admin can view (company-scoped).
    const scopeId = req.user.companyOwnerId || req.user.userId;
    if (
      invoice.shipperId._id.toString() !== scopeId &&
      invoice.carrierId._id.toString() !== scopeId &&
      req.user.role !== 'admin'
    ) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    res.json(invoice);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch invoice' });
  }
});

// ────────────────────────────────────────────────────────────────────────────
// POST /api/payments/webhook — Stripe webhook (uses req.rawBody captured by express.json verify)
// ────────────────────────────────────────────────────────────────────────────
router.post('/webhook', async (req, res) => {
  const stripe = getStripe();
  if (!stripe) return res.status(200).end();

  let event;
  try {
    event = stripe.webhooks.constructEvent(
      req.rawBody || req.body,
      req.headers['stripe-signature'],
      process.env.STRIPE_WEBHOOK_SECRET
    );
  } catch (err) {
    console.error('Webhook signature error:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  try {
    const result = await handleWebhookEvent(event);
    if (!result.handled) {
      console.log(`[Webhook] Unhandled event type: ${event.type}`);
    }
  } catch (err) {
    // Return 5xx so Stripe retries the delivery (the idempotency claim was rolled
    // back in handleWebhookEvent). Returning 200 here would drop the event forever.
    console.error('[Webhook] Handler error:', err.message);
    return res.status(500).json({ error: 'Webhook handler failed' });
  }

  res.json({ received: true });
});

module.exports = router;
