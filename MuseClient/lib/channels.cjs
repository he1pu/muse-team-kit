'use strict';
/*
 * 消息通道（channels.status / link / unlink）
 */

async function getChannelsStatus(conn) {
  return await conn.call('channels.status', {});
}

async function linkChannel(conn, params = {}) {
  return await conn.call('channels.link', params);
}

async function unlinkChannel(conn, params = {}, opts = {}) {
  if (!opts.confirm) throw new Error('解绑消息通道属于高危操作，请显式传入 confirm=true（CLI: --confirm）');
  return await conn.call('channels.unlink', params);
}

module.exports = {
  getChannelsStatus,
  linkChannel,
  unlinkChannel,
};
