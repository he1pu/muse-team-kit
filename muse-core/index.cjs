'use strict';
const paths = require('./lib/paths.cjs');
const proxy = require('./lib/proxy.cjs');
const noise = require('./lib/noise.cjs');
const auth = require('./lib/auth.cjs');
const loginGuard = require('./lib/login-guard.cjs');
const routes = require('./lib/routes.cjs');
const client = require('./lib/client.cjs');
const approvals = require('./lib/approvals.cjs');

module.exports = {
  ...paths,
  ...proxy,
  ...noise,
  ...auth,
  ...loginGuard,
  ...routes,
  ...client,
  ...approvals,
};
