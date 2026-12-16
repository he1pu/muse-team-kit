'use strict';
const core = require('../muse-core/index.cjs');
const chat = require('./lib/chat.cjs');
const approvals = require('./lib/approvals.cjs');
const permissions = require('./lib/permissions.cjs');
const browser = require('./lib/browser.cjs');
const vault = require('./lib/vault.cjs');
const connectors = require('./lib/connectors.cjs');
const channels = require('./lib/channels.cjs');
const dataControls = require('./lib/data-controls.cjs');
const devices = require('./lib/devices.cjs');
const quota = require('./lib/quota.cjs');
const invite = require('./lib/invite.cjs');

module.exports = {
  core,
  chat,
  approvals,
  permissions,
  browser,
  vault,
  connectors,
  channels,
  dataControls,
  devices,
  quota,
  invite,
};
