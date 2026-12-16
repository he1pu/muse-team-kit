'use strict';
/*
 * 权限设置（sentinel + daemon inventory）
 * 涵盖：连接器/网页默认询问策略、8 项直接网络协议开关、权限总览、活跃/作用域规则与重置默认
 */

const PROTOCOL_KEYS = [
  'ssh',
  'email_smtp',
  'email_mailbox',
  'databases',
  'ftp',
  'dns_external',
  'other_tcp',
  'other_udp',
];

const DEFAULT_MODES = new Set(['auto_allow', 'always_ask']);
const PROTOCOL_MODES = new Set(['ask', 'deny']);

async function getSettings(conn) {
  const res = await conn.call('permissions.settings', {});
  return {
    connector_default: res.connector_default,
    network_default: res.network_default,
    tproxy_mode: res.tproxy_mode,
    mitm_mode: res.mitm_mode,
    sni_rejection_mode: res.sni_rejection_mode,
    protocols: (res.protocols || []).map(p => ({
      key: p.key,
      title: p.title,
      mode: p.mode,
      default_mode: p.default_mode,
      mode_options: p.mode_options,
      ports: p.ports,
    })),
  };
}

async function getInventory(conn) {
  return await conn.call('permissions.inventory', {});
}

async function setDefault(conn, opts = {}) {
  const { surface, mode, reason } = opts;
  if (surface !== 'connector' && surface !== 'network') {
    throw new Error('surface 必须是 connector 或 network');
  }
  if (!DEFAULT_MODES.has(mode)) {
    throw new Error(`mode 必须是 ${[...DEFAULT_MODES].join(' | ')}`);
  }
  const field = surface === 'connector' ? 'connector_default' : 'network_default';
  return await conn.call('permissions.settings.update', {
    [field]: mode,
    reason: reason || `Update ${field} to ${mode} via MuseClient`,
  });
}

async function setProtocol(conn, opts = {}) {
  const { key, mode, reason } = opts;
  if (!PROTOCOL_MODES.has(mode)) {
    throw new Error(`直接网络协议 mode 必须是 ${[...PROTOCOL_MODES].join(' | ')}`);
  }
  const protocols = {};
  if (key === 'all') {
    for (const k of PROTOCOL_KEYS) protocols[k] = mode;
  } else {
    if (!PROTOCOL_KEYS.includes(key)) {
      throw new Error(`未知直接网络协议 "${key}"，可选: ${PROTOCOL_KEYS.join(', ')}, all`);
    }
    protocols[key] = mode;
  }
  return await conn.call('permissions.settings.update', {
    protocols,
    reason: reason || `Set direct network protocol ${key}=${mode} via MuseClient`,
  });
}

async function getActivePermissions(conn, opts = {}) {
  const params = {};
  if (opts.limit) params.limit = opts.limit;
  if (opts.purchasePreapproval) params.purchase_preapproval = true;
  return await conn.call('egress.permissions.active', params);
}

async function getScopedPermissions(conn, opts = {}) {
  const { scopeType, scopeId, connectors } = opts;
  if (!scopeType || !scopeId) throw new Error('missing scopeType or scopeId');
  const params = { scope_type: scopeType, scope_id: scopeId };
  if (connectors) params.connectors = connectors;
  return await conn.call('egress.permissions.scoped', params);
}

async function setScopedPermission(conn, opts = {}) {
  const { scopeType, scopeId, expectedRevision, connector, method, mode, displayName } = opts;
  if (!scopeType || !scopeId || !connector || !method || !mode) {
    throw new Error('missing required scoped permission fields');
  }
  return await conn.call('egress.permissions.scoped.update', {
    scope_type: scopeType,
    scope_id: scopeId,
    ...(expectedRevision !== undefined ? { expected_revision: expectedRevision } : {}),
    connector,
    method,
    mode,
    ...(displayName ? { display_name: displayName } : {}),
  });
}

async function resetPermissions(conn, opts = {}) {
  if (!opts.confirm) throw new Error('重置全部权限为默认值属于高危操作，请显式传入 confirm=true（CLI: --confirm）');
  await conn.call('egress.permissions.reset', {
    reason: opts.reason || 'Reset permissions to defaults via MuseClient.',
  });
  return await getSettings(conn);
}

module.exports = {
  PROTOCOL_KEYS,
  DEFAULT_MODES,
  PROTOCOL_MODES,
  getSettings,
  getInventory,
  setDefault,
  setProtocol,
  getActivePermissions,
  getScopedPermissions,
  setScopedPermission,
  resetPermissions,
};
