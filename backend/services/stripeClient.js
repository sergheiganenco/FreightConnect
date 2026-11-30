// The one Stripe client for the server. Returns null while STRIPE_SECRET_KEY is not set:
// every caller treats null as "payments are off" and moves no money.
let client = null;

module.exports = function getStripe() {
  if (!process.env.STRIPE_SECRET_KEY) return null;
  if (!client) client = require('stripe')(process.env.STRIPE_SECRET_KEY);
  return client;
};
