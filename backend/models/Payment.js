const mongoose = require('mongoose');

/**
 * Payment — tracks each Stripe transaction for a load.
 * A load can have multiple payment events (authorized → captured → transferred).
 */
const PaymentSchema = new mongoose.Schema({
  loadId:    { type: mongoose.Schema.Types.ObjectId, ref: 'Load', required: true },
  invoiceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Invoice' },
  shipperId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  carrierId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },

  // Canonical money fields — integer cents (source of truth)
  amountCents:        { type: Number },
  platformFeeCents:   { type: Number, default: 0 },
  carrierPayoutCents: { type: Number },   // amountCents - platformFeeCents

  // Dollar shadow fields (backward-compat, app convention)
  amount:       { type: Number, required: true },
  platformFee:  { type: Number, default: 0 },
  carrierPayout:{ type: Number },   // amount - platformFee

  status: {
    type: String,
    // captured  = funds captured into escrow, carrier payout not yet transferred
    // cancelled = authorization hold released (load cancelled before delivery)
    // disputed  = cardholder chargeback opened
    enum: ['pending', 'in_escrow', 'captured', 'released', 'refunded', 'cancelled', 'disputed', 'failed'],
    default: 'pending',
  },

  // Stripe IDs
  stripePaymentIntentId: { type: String, index: true },
  // Lets the shipper's browser confirm the hold. Hidden from queries so it never reaches the carrier.
  stripeClientSecret:    { type: String, select: false },
  stripeTransferId:      String,   // payout to carrier after delivery
  stripeChargeId:        String,

  // Fixed when the hold is made (Stripe cannot redirect a charge later):
  //   direct   = charged for the carrier's own Stripe account; the platform only receives its fee
  //   platform = the platform collects and passes the money on (factoring notice, or no payout account yet)
  route: { type: String, enum: ['direct', 'platform'], default: 'platform' },
  // Set at delivery: the card is charged once this time has passed, unless the load is disputed first.
  captureAfter: { type: Date, default: null },
  // Card holds expire after a few days; the settlement job replaces an old one (freightPayment.renewHold).
  holdRenewedAt:     { type: Date, default: null },
  holdRenewFailedAt: { type: Date, default: null },   // the card refused; staff were told, not retried

  // Who a captured-but-unpaid payout belongs to, fixed at capture. 'factor' is permanent: the money
  // is owed to the factoring company and must never later be sent to the carrier.
  payoutRoute: { type: String, enum: ['carrier', 'factor', 'held'] },

  // Set when an admin records that the factoring company was paid outside the app.
  factorPaidAt:  Date,
  factorPaidRef: String,   // cheque / ACH reference the admin entered
  factorPaidBy:  { type: mongoose.Schema.Types.ObjectId, ref: 'User' },

  releasedAt: Date,
  refundedAt: Date,
  failedAt:   Date,
}, { timestamps: true });

// Indexes for common query patterns
PaymentSchema.index({ loadId: 1 });
PaymentSchema.index({ carrierId: 1, status: 1 });
PaymentSchema.index({ shipperId: 1, status: 1 });
PaymentSchema.index({ status: 1, captureAfter: 1 });

module.exports = mongoose.model('Payment', PaymentSchema);
