// /api/loads: every load action. The routes live in routes/loads/, one file per topic.
// 'board' must stay ahead of 'detail': its fixed paths (/open, /my-loads, ...) would otherwise be read as GET /:id.
const express = require('express');

const TOPICS = ['board', 'posting', 'booking', 'detail', 'status', 'windows', 'stops', 'cancel', 'pickupRisk', 'checkCalls', 'disputes', 'reconsign', 'accessorials'];

module.exports = (io) => {
  const router = express.Router();
  const shared = require('./loads/shared')(io);
  for (const topic of TOPICS) require(`./loads/${topic}`)(router, shared);
  return router;
};
