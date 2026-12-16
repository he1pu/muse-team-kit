'use strict';
/*
 * muse.ai 官方 Noise RPC 路由表（按实际前端模块 519678 / 381438 / 32488 整理）
 * 每条定义：{ m: HTTP动词, path: 路径模板, svc: 目标服务(默认 daemon), stream?, binary?, emptyBody? }
 */
const ROUTES = {
  // ---- 聊天与会话 (daemon) ----
  'chat.history': { m: 'GET', path: '/chat/history', svc: 'daemon' },
  'chat.history_window': { m: 'GET', path: '/chat/history-window', svc: 'daemon' },
  'chat.stream': { m: 'POST', path: '/chat/stream', svc: 'daemon', stream: true },
  'chat.stream_events': { m: 'POST', path: '/chat/stream-events', svc: 'daemon', stream: true },
  'chat.subscribe': { m: 'POST', path: '/chat/subscribe', svc: 'daemon', stream: true },
  'chat.cancel': { m: 'POST', path: '/chat/cancel', svc: 'daemon' },
  'chat.delete_turn': { m: 'POST', path: '/api/chat/delete-turn', svc: 'daemon' },
  'chat.delete_message': { m: 'POST', path: '/api/chat/delete-message', svc: 'daemon' },
  'chat.message_get': { m: 'GET', path: '/chat/message', svc: 'daemon' },
  'chat.search': { m: 'GET', path: '/chat/search', svc: 'daemon' },
  'chat.mark_seen': { m: 'POST', path: '/api/chat/{thread_id}/seen', svc: 'daemon' },
  'chat.unread_count': { m: 'GET', path: '/chat/unread-count', svc: 'daemon' },
  'sessions.list': { m: 'GET', path: '/api/session/list', svc: 'daemon' },
  'sessions.get': { m: 'GET', path: '/api/session/list/{id}', svc: 'daemon' },
  'session.start': { m: 'POST', path: '/session/start', svc: 'daemon' },
  'session.rename': { m: 'POST', path: '/session/rename', svc: 'daemon' },
  'session.archive': { m: 'POST', path: '/session/archive', svc: 'daemon' },
  'session.unarchive': { m: 'POST', path: '/session/unarchive', svc: 'daemon' },
  'session.pin': { m: 'POST', path: '/session/pin', svc: 'daemon' },
  'session.unpin': { m: 'POST', path: '/session/unpin', svc: 'daemon' },
  'session.delete': { m: 'POST', path: '/session/delete', svc: 'daemon' },

  // ---- 审批与权限 (sentinel / daemon) ----
  'egress.approvals': { m: 'GET', path: '/approvals', svc: 'sentinel' },
  'egress.approval': { m: 'GET', path: '/approvals/{approval_id}', svc: 'sentinel' },
  'egress.approval.decide': { m: 'POST', path: '/approvals/{approval_id}/decide', svc: 'sentinel' },
  'egress.approval.history': { m: 'GET', path: '/approvals/history', svc: 'sentinel' },
  'egress.permissions': { m: 'GET', path: '/permissions', svc: 'sentinel' },
  'egress.permissions.active': { m: 'GET', path: '/permissions/active', svc: 'sentinel' },
  'egress.permissions.active.update': { m: 'PATCH', path: '/permissions/active', svc: 'sentinel' },
  'egress.permissions.scoped': { m: 'GET', path: '/permissions/scopes/{scope_type}/{scope_id}', svc: 'sentinel' },
  'egress.permissions.scoped.update': { m: 'PATCH', path: '/permissions/scopes/{scope_type}/{scope_id}', svc: 'sentinel' },
  'egress.permissions.revoke': { m: 'POST', path: '/permissions/revoke', svc: 'sentinel' },
  'egress.permissions.reset': { m: 'POST', path: '/permissions/reset', svc: 'sentinel' },
  'egress.permissions.network_rules': { m: 'PATCH', path: '/permissions/network-rules', svc: 'sentinel' },
  'egress.permissions.connector': { m: 'PATCH', path: '/permissions/connectors/{connector}', svc: 'sentinel' },
  'egress.permissions.connector.reset': { m: 'DELETE', path: '/permissions/connectors/{connector}', svc: 'sentinel' },
  'permissions.settings': { m: 'GET', path: '/permissions/settings', svc: 'sentinel' },
  'permissions.settings.update': { m: 'PATCH', path: '/permissions/settings', svc: 'sentinel' },
  'permissions.inventory': { m: 'GET', path: '/permissions/inventory', svc: 'daemon' },

  // ---- 安全存储 / 凭证 (authd / vault / daemon) ----
  'credentials.list': { m: 'GET', path: '/v1/credentials/list', svc: 'authd' },
  'credentials.catalog': { m: 'GET', path: '/v1/credentials/catalog', svc: 'authd' },
  'credentials.catalog.details': { m: 'GET', path: '/v1/credentials/catalog/details', svc: 'authd' },
  'credentials.catalog.update': { m: 'POST', path: '/v1/credentials/catalog/update', svc: 'authd' },
  'credentials.catalog.delete': { m: 'POST', path: '/v1/credentials/catalog/delete', svc: 'authd' },
  'credentials.register': { m: 'POST', path: '/v1/credentials/register', svc: 'authd' },
  'credentials.capture': { m: 'POST', path: '/v1/credentials/capture', svc: 'authd' },
  'credentials.capture.update': { m: 'PUT', path: '/v1/credentials/capture', svc: 'authd' },
  'credentials.delete': { m: 'POST', path: '/v1/credentials/delete', svc: 'authd' },
  'widgets.state.set': { m: 'POST', path: '/widgets/state', svc: 'daemon' },
  'widgets.credential_capture_completed': { m: 'POST', path: '/widgets/credential-capture-completed', svc: 'daemon' },
  'vault.luks_status': { m: 'GET', path: '/luks/status', svc: 'vault' },

  // ---- 连接器 (daemon) ----
  'connectors.list': { m: 'GET', path: '/connectors', svc: 'daemon' },
  'connectors.homepage': { m: 'GET', path: '/connectors/homepage', svc: 'daemon' },
  'connectors.get': { m: 'GET', path: '/connectors/{id}', svc: 'daemon' },
  'connectors.connect_info': { m: 'GET', path: '/connectors/{id}/connect/info', svc: 'daemon' },
  'connectors.connect': { m: 'POST', path: '/connectors/{id}/connect', svc: 'daemon' },
  'connectors.reconnect': { m: 'POST', path: '/connectors/{id}/reconnect', svc: 'daemon' },
  'connectors.disconnect': { m: 'POST', path: '/connectors/{id}/disconnect', svc: 'daemon' },
  'connectors.permissions': { m: 'GET', path: '/connectors/{id}/permissions', svc: 'daemon' },
  'connectors.accounts': { m: 'GET', path: '/connectors/{id}/accounts', svc: 'daemon' },
  'connectors.accounts_link': { m: 'POST', path: '/connectors/{id}/accounts/link', svc: 'daemon' },
  'connectors.accounts_unlink': { m: 'POST', path: '/connectors/{id}/accounts/{account_id}/unlink', svc: 'daemon' },
  'connectors.accounts_reconnect': { m: 'POST', path: '/connectors/{id}/accounts/{account_id}/reconnect', svc: 'daemon' },

  // ---- 浏览器设置 (daemon) ----
  'browser.cookies.clear': { m: 'POST', path: '/api/browser/cookies/clear', svc: 'daemon' },
  'browser.local_testing.get': { m: 'GET', path: '/api/browser/local-testing', svc: 'daemon' },
  'browser.local_testing.set': { m: 'PATCH', path: '/api/browser/local-testing', svc: 'daemon' },

  // ---- 消息通道 (daemon) ----
  'channels.status': { m: 'GET', path: '/channels/status', svc: 'daemon' },
  'channels.link': { m: 'POST', path: '/channels/link', svc: 'daemon' },
  'channels.unlink': { m: 'POST', path: '/channels/unlink', svc: 'daemon' },

  // ---- 设备 / 节点 (daemon) ----
  'node.list': { m: 'POST', path: '/api/nodes/list', svc: 'daemon' },
  'node.rename': { m: 'POST', path: '/api/nodes/rename', svc: 'daemon' },
  'node.unpair': { m: 'POST', path: '/api/nodes/unpair', svc: 'daemon' },
  'node.disconnect': { m: 'POST', path: '/api/nodes/disconnect', svc: 'daemon' },

  // ---- 数据控制 / 模型 / 健康 / 邀请徽章 (daemon) ----
  'product_improvements.get': { m: 'GET', path: '/api/product-improvements', svc: 'daemon' },
  'product_improvements.set': { m: 'POST', path: '/api/product-improvements', svc: 'daemon' },
  'dyi.export': { m: 'POST', path: '/api/dyi/export', svc: 'daemon', binary: true, emptyBody: true },
  'invite.badge.get': { m: 'GET', path: '/api/invite/badge', svc: 'daemon' },
  'invite.badge.seen': { m: 'POST', path: '/api/invite/badge/seen', svc: 'daemon' },
  'model.get': { m: 'GET', path: '/model', svc: 'daemon' },
  'model.set': { m: 'POST', path: '/model', svc: 'daemon' },
  'config.get': { m: 'GET', path: '/config', svc: 'daemon' },
  'config.update': { m: 'PATCH', path: '/config', svc: 'daemon' },
  'vm.health': { m: 'GET', path: '/health', svc: 'daemon' },
  'connection.ping': { m: 'POST', path: '/api/ping', svc: 'daemon' },
  'client.register_capabilities': { m: 'POST', path: '/client/register-capabilities', svc: 'daemon' },
};

module.exports = { ROUTES };
