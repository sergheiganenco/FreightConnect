// /api/users: accounts, company teams, profiles and carrier fleets. The routes live in routes/users/, one file per topic.
const express = require('express');

const router = express.Router();
for (const topic of ['account', 'team', 'profile', 'fleet', 'truckLoads']) router.use(require(`./users/${topic}`));

module.exports = router;
