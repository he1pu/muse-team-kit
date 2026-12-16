'use strict';
/*
 * 安全存储（Vault / authd 凭证目录）与对话内安全存储卡片闭环处理
 */
const crypto = require('crypto');

const ALLOWED_AGENT_PERMISSIONS = new Set(['ask', 'allow', 'allow_for_origin', 'deny']);

async function listCredentials(conn, opts = {}) {
  const params = {
    credential_type: opts.type || 'browser',
    limit: opts.limit || 50,
  };
  if (opts.cursor) params.cursor = opts.cursor;
  if (opts.authProvider) params.auth_provider = opts.authProvider;
  return await conn.call('credentials.catalog', params);
}

async function getCredential(conn, id, opts = {}) {
  if (!id) throw new Error('missing credential id');
  return await conn.call('credentials.catalog.details', {
    credential_type: opts.type || 'browser',
    id,
  });
}

function buildCredentialFields({ username, password }) {
  const fields = [];
  if (username !== undefined && username !== null && username !== '') {
    fields.push({ name: 'username', value: String(username), protected: true });
  }
  if (password !== undefined && password !== null && password !== '') {
    fields.push({ name: 'password', value: String(password), protected: true });
  }
  return fields;
}

async function addCredential(conn, opts = {}) {
  const { url, username, password, label, authMethod } = opts;
  if (!url) throw new Error('missing url');
  const fields = buildCredentialFields({ username, password });
  if (fields.length === 0) throw new Error('至少需要提供 username 或 password');
  const body = {
    page_url: url,
    lifetime: 'persist',
    idempotency_key: opts.idempotencyKey || crypto.randomUUID(),
    fields,
  };
  if (label) body.label = label;
  if (authMethod) body.auth_method = authMethod;
  const res = await conn.call('credentials.capture', body);
  return { id: res && (res.id || res.credential_id), raw: res };
}

async function updateCredential(conn, opts = {}) {
  const { id, url, username, password, label, authMethod } = opts;
  if (!id) throw new Error('missing credential id');
  if (!url) throw new Error('missing url');
  const body = {
    credential_id: id,
    page_url: url,
    lifetime: 'persist',
  };
  const fields = buildCredentialFields({ username, password });
  if (fields.length > 0) body.fields = fields;
  if (label !== undefined) body.label = label;
  if (authMethod) body.auth_method = authMethod;
  return await conn.call('credentials.capture.update', body);
}

async function setCredentialPermission(conn, opts = {}) {
  const { id, permission } = opts;
  if (!id) throw new Error('missing credential id');
  if (!ALLOWED_AGENT_PERMISSIONS.has(permission)) {
    throw new Error(`非法 permission "${permission}"，可选: ${[...ALLOWED_AGENT_PERMISSIONS].join(', ')}`);
  }
  return await conn.call('credentials.catalog.update', {
    id,
    fields: [],
    agent_permission: permission,
  });
}

async function deleteCredential(conn, id, opts = {}) {
  if (!id) throw new Error('missing credential id');
  if (!opts.confirm) throw new Error('删除安全存储凭据属于高危不可逆操作，请显式传入 confirm=true（CLI: --confirm）');
  return await conn.call('credentials.catalog.delete', {
    credential_type: opts.type || 'browser',
    id,
  });
}

/*
 * 响应对话内弹出的安全存储卡片（完整 3 步官方闭环）：
 *   1. 若未提供已有 credentialId，先通过 credentials.capture 写入新凭据；
 *   2. 携带 credential_id 批准对应的审批单（egress.approval.decide）；
 *   3. 通知 daemon 卡片已完成（widgets.credential_capture_completed）。
 */
async function fulfillCredentialCard(conn, opts = {}) {
  const { approvalId, decision = 'allow_once' } = opts;
  if (!approvalId) throw new Error('missing approvalId');

  let credentialId = opts.credentialId || null;
  let created = null;
  if (!credentialId) {
    created = await addCredential(conn, opts);
    credentialId = created.id;
    if (!credentialId) throw new Error('凭据创建成功但服务端未返回 credential id');
  }

  const decided = await conn.call('egress.approval.decide', {
    approval_id: approvalId,
    decision,
    credential_id: credentialId,
    notification_channel: 'ui',
  });

  const completed = await conn.call('widgets.credential_capture_completed', {
    approval_id: approvalId,
    credential_id: credentialId,
  });

  return {
    approval_id: approvalId,
    credential_id: credentialId,
    created: Boolean(created),
    decided,
    completed,
  };
}

module.exports = {
  ALLOWED_AGENT_PERMISSIONS,
  listCredentials,
  getCredential,
  addCredential,
  updateCredential,
  setCredentialPermission,
  deleteCredential,
  fulfillCredentialCard,
};
