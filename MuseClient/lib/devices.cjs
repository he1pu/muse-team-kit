'use strict';
/*
 * 设备 / 节点管理（node.list / node.rename / node.unpair + tRPC settings.revokeDeviceTokens）
 */
const { trpcMutation } = require('../../muse-core/lib/client.cjs');

async function listDevices(conn) {
  return await conn.call('node.list', {});
}

async function renameDevice(conn, opts = {}) {
  const { nodeId, name } = opts;
  if (!nodeId) throw new Error('missing nodeId');
  if (!name || !String(name).trim()) throw new Error('missing name');
  return await conn.call('node.rename', { node_id: nodeId, name: String(name).trim() });
}

async function unpairDevice(conn, opts = {}) {
  const { nodeId, confirm, revokeTokens = true } = opts;
  if (!nodeId) throw new Error('missing nodeId');
  if (!confirm) throw new Error('解绑设备属于高危不可逆操作，请显式传入 confirm=true（CLI: --confirm）');

  let tokenRevoked = false;
  let tokenRevokeError = null;
  if (revokeTokens) {
    try {
      await trpcMutation('settings.revokeDeviceTokens', { deviceId: nodeId }, opts);
      tokenRevoked = true;
    } catch (e) {
      tokenRevokeError = e.message;
    }
  }
  const unpaired = await conn.call('node.unpair', { node_id: nodeId });
  return { node_id: nodeId, token_revoked: tokenRevoked, token_revoke_error: tokenRevokeError, unpaired };
}

module.exports = {
  listDevices,
  renameDevice,
  unpairDevice,
};
