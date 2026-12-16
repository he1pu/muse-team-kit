'use strict';
/*
 * 连接器管理（过滤摘要避免 350KB 大包塞满上下文；外部 OAuth 直接返回授权链接）
 */
const { flattenConnectorPermissions } = require('./browser.cjs');

function summarizeConnector(c) {
  return {
    id: c.id,
    name: c.name,
    state: c.state,
    management_kind: c.management_kind || null,
    needs_reauth: Boolean(c.needs_reauth),
    supports_multiple_accounts: Boolean(c.supports_multiple_accounts),
    is_custom: Boolean(c.is_custom),
    description: c.description || '',
  };
}

async function listConnectors(conn, opts = {}) {
  const res = await conn.call('connectors.list', {});
  let list = (res && Array.isArray(res.connectors)) ? res.connectors : [];
  if (opts.state) {
    list = list.filter(c => String(c.state || '').toLowerCase() === String(opts.state).toLowerCase());
  }
  if (opts.search) {
    const q = String(opts.search).toLowerCase();
    list = list.filter(c =>
      String(c.id || '').toLowerCase().includes(q) ||
      String(c.name || '').toLowerCase().includes(q) ||
      String(c.description || '').toLowerCase().includes(q)
    );
  }
  return {
    count: list.length,
    connectors: opts.raw ? list : list.map(summarizeConnector),
  };
}

async function getConnector(conn, id) {
  if (!id) throw new Error('missing connector id');
  return await conn.call('connectors.get', { id });
}

async function getConnectorPermissions(conn, id) {
  if (!id) throw new Error('missing connector id');
  const res = await conn.call('connectors.permissions', { id });
  return { connector: id, methods: flattenConnectorPermissions(res) };
}

async function setConnectorPermissions(conn, id, methodsMap) {
  if (!id) throw new Error('missing connector id');
  if (!methodsMap || typeof methodsMap !== 'object' || Object.keys(methodsMap).length === 0) {
    throw new Error('missing methods map');
  }
  await conn.call('egress.permissions.connector', {
    connector: id,
    methods: methodsMap,
    actor: 'ui',
  });
  return await getConnectorPermissions(conn, id);
}

async function getConnectorAccounts(conn, id) {
  if (!id) throw new Error('missing connector id');
  return await conn.call('connectors.accounts', { id });
}

function normalizeConnectResult(id, res) {
  const action = res && res.action;
  const authUrl = (action && action.url) || (res && (res.url || res.auth_url || res.redirect_url)) || null;
  if (authUrl) {
    return {
      status: 'oauth_required',
      id,
      url: authUrl,
      action: action || null,
      note: '该连接器需要外部 OAuth / 账号中心授权，请将此链接交给用户在浏览器中完成授权。',
    };
  }
  return {
    status: res && res.connected ? 'connected' : 'ok',
    id,
    result: res,
  };
}

async function connectConnector(conn, id, opts = {}) {
  if (!id) throw new Error('missing connector id');
  const params = { id };
  if (opts.sessionId) params.session_id = opts.sessionId;
  const res = await conn.call('connectors.connect', params);
  return normalizeConnectResult(id, res);
}

async function reconnectConnector(conn, id, opts = {}) {
  if (!id) throw new Error('missing connector id');
  const params = { id };
  if (opts.sessionId) params.session_id = opts.sessionId;
  const res = await conn.call('connectors.reconnect', params);
  return normalizeConnectResult(id, res);
}

async function disconnectConnector(conn, id, opts = {}) {
  if (!id) throw new Error('missing connector id');
  if (!opts.confirm) throw new Error('断开连接器属于高危操作，请显式传入 confirm=true（CLI: --confirm）');
  return await conn.call('connectors.disconnect', { id });
}

module.exports = {
  listConnectors,
  getConnector,
  getConnectorPermissions,
  setConnectorPermissions,
  getConnectorAccounts,
  connectConnector,
  reconnectConnector,
  disconnectConnector,
};
