# Stripe Go-Live Runbook

Payments are **built and dormant**. Nothing charges a real card until you set
keys and (for detention collection) flip a flag. This document is the checklist
to enable Stripe safely for field testing — **in stages**, not all at once.

## What Stripe controls — two independent things

| Capability | Status | Turned on by |
|---|---|---|
| **Freight payment** (card hold at booking → charged 48 hours after delivery, paid straight to the carrier) | built, tested against a mock; **not yet run against Stripe** | `STRIPE_SECRET_KEY` + `STRIPE_WEBHOOK_SECRET` |
| **Path B: off-session detention collection** (charge shipper's saved card for approved detention) | built, unit-tested, **flag-gated** | the above **AND** `ENABLE_ACCESSORIAL_COLLECTION=true` |

**Key safety property:** setting the Stripe keys enables **escrow only**. The
newer off-session collection stays OFF until you explicitly set
`ENABLE_ACCESSORIAL_COLLECTION=true`. With the flag off, approved detention
settles via **Path A (accrual)** exactly as it does today. This lets you
field-test escrow first and collection later.

## How the freight money moves

1. **Booking.** The shipper's card is authorised (a hold). Nothing is charged.
2. **Delivery.** A 48-hour window starts. A dispute filed in it stops the charge until an admin decides.
3. **Window ends.** `jobs/paymentSettlementMonitor` charges the card.
   - **Direct (the normal case).** The hold was created as a Stripe *destination charge* for the carrier's own
     Connect account (`transfer_data.destination` + `application_fee_amount`). Stripe pays the carrier and hands
     the platform only its fee. The platform never holds the freight money.
   - **Platform-collected.** Used only when the carrier may not be paid directly: a factoring notice is on file
     (the money is owed to the factor) or the carrier had no payout account at booking. The platform collects,
     then sends the payout, owes the factor (paid by bank transfer, recorded on the operations desk), or holds it.
4. **Dispute decided.** Only the carrier's share of the hold is charged; the rest is never taken.

Code: `backend/services/freightPayment.js`.

**Extra charges** (detention, lumper, cancelled-truck fee) follow the same two routes, without the 48-hour window:
when the shipper approves, the saved card is charged and Stripe pays the carrier's account directly; a factored
carrier's charge is collected by the platform and owed to the factor. With Stripe on, an approved charge is never
paid out before the shipper's money is in. Card charging stays off until `ENABLE_ACCESSORIAL_COLLECTION=true`
(and `ENABLE_TONU_COLLECTION=true` for the cancelled-truck fee). Code: `backend/services/accessorialPayment.js`.

**Check these against Stripe test mode before real money** (they follow Stripe's documented API but have only
run against a mock):
- [ ] A manual-capture PaymentIntent with `transfer_data.destination` and `application_fee_amount` is accepted
      for an Express account that has finished onboarding, and refused cleanly for one that has not.
- [ ] Capturing with `amount_to_capture` below the authorised amount releases the remainder (dispute split).
- [ ] Capturing with `application_fee_amount` equal to the captured amount leaves the carrier's account with
      nothing (used when a factoring notice arrives after booking).
- [ ] A card authorisation lasts 5 to 7 days. A hold older than 4 days is replaced automatically on the same
      saved card (the 15-minute settlement job). Test in test mode: age a hold, check a new one appears and the
      old one is cancelled; then with a declining test card, check the shipper and admins are notified.

## Stage 0 — Prerequisites (Stripe test mode)

1. Create a Stripe account; stay in **Test mode**.
2. Enable **Stripe Connect** (Express accounts) for carrier payouts.
3. Get your keys: `sk_test_…`, `pk_test_…`.

## Stage 1 — Enable escrow (test mode)

Set on the **backend**:
```
STRIPE_SECRET_KEY=sk_test_...
STRIPE_WEBHOOK_SECRET=whsec_...        # from the webhook you create below
STRIPE_PUBLISHABLE_KEY=pk_test_...
# ENABLE_ACCESSORIAL_COLLECTION stays false / unset for now
```
Set on the **frontend**:
```
REACT_APP_STRIPE_PUBLIC_KEY=pk_test_...
```

**Webhook** — create an endpoint pointing at `POST /api/payments/webhook`
(use a Stripe CLI tunnel or a public URL) and subscribe to:
- `payment_intent.amount_capturable_updated`  (escrow hold confirmed)
- `payment_intent.succeeded`                  (capture / off-session collection)
- `payment_intent.payment_failed`
- `payment_intent.canceled`
- `transfer.created`                          (carrier payout on platform-collected payments)
- `charge.dispute.created`
- `charge.refunded`

Copy the signing secret into `STRIPE_WEBHOOK_SECRET`.

**Field test — escrow happy path:**
1. Carrier completes Stripe Connect onboarding (`/connect/onboard`).
2. Shipper funds escrow on an accepted load (test card `4242 4242 4242 4242`).
3. Confirm the hold: webhook flips the load to `escrowFunded` / payment `in_escrow`.
4. Deliver → wait out the 48-hour window (or set `captureAfter` on the payment to a past time) → the settlement
   job charges the card → confirm the carrier's Connect account received the amount less the fee.
5. Reconcile the ledger (`/api/ledger` / admin Ledger page).

## Stage 2 — Enable off-session detention collection (Path B)

Only after Stage 1 is solid on the field. This is a **Merchant-Initiated
Transaction** — do the compliance items first.

**Before flipping the flag:**
- [ ] Card is saved at escrow funding (`setup_future_usage: 'off_session'`) and
      `User.stripe.defaultPaymentMethodId` is populated (via webhook).
- [ ] The **mandate** disclosure is shown and accepted at funding (the
      FundEscrowDialog checkbox records `User.stripe.accessorialMandate`). Have
      counsel confirm the wording.
- [ ] Wire the **SCA / 3-D Secure completion** on the frontend: when approval
      returns `{ requiresAction, clientSecret }`, call `stripe.confirmCardPayment(clientSecret)`
      to let the shipper authenticate. (Backend already returns the clientSecret;
      the UI currently just shows a "verify with your bank" message.)

**Turn it on:**
```
ENABLE_ACCESSORIAL_COLLECTION=true
```

**Field test — collection happy path + edge cases** (Stripe test cards):
- Success: `4242 4242 4242 4242` → approve detention → charge succeeds → carrier settled.
- **SCA required:** `4000 0025 0000 3155` → approve → `requiresAction` → complete 3DS → webhook settles.
- Decline: `4000 0000 0000 9995` → approve → `402` returned, charge stays pending, carrier not paid.
- No saved card / no mandate → falls back to Path A accrual (no charge attempt).

## Rollback / kill switch

- **Disable collection instantly:** set `ENABLE_ACCESSORIAL_COLLECTION=false`
  and restart. Detention reverts to Path A accrual; nothing else changes.
- **Disable all Stripe:** unset `STRIPE_SECRET_KEY`. Escrow + collection both
  degrade gracefully (no crashes; the app runs exactly as in the no-Stripe demo).

## Compliance items (not code — confirm with counsel before real money)

- FMCSA broker authority / BMC-84 bond status. On the direct route the platform takes a fee but does not hold
  the freight money; ask counsel whether that changes the answer.
- Money-transmitter / escrow-agent licensing per operating state. It still matters for platform-collected
  payments and extra charges of factored carriers, which the platform collects and owes to the factor.
- The accessorial mandate wording (off-session MIT authorization).

## Go-live (live mode)

Repeat Stages 1–2 with **live** keys (`sk_live_…`, `pk_live_…`), a live webhook
endpoint, real Connect onboarding, and real bank details. Keep
`ENABLE_ACCESSORIAL_COLLECTION=false` until escrow is proven in production, then
enable collection.
