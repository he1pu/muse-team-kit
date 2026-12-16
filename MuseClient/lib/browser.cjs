'use strict';
/*
 * 浏览器设置（内置 "browser" 连接器权限 + 清除云浏览器 Cookie）
 */

function flattenConnectorPermissions(res) {
  const methods = [];
  for (const sec of (res && res.sections) || []) {
    for (const grp of sec.groups || []) {
      for (const m of grp.methods || []) {
        methods.push({
          key: m.key,
          label: m.label,
          group: grp.label,
          mode: m.mode,
          mode_options: m.mode_options || [],
          mode_source: m.mode_source,
        });
      }
    }
  }
  return methods;
}

async function getBrowserPermissions(conn) {
  const res = await conn.call('connectors.permissions', { id: 'browser' });
  return {
    connector: 'browser',
    methods: flattenConnectorPermissions(res),
  };
}

async function setBrowserPermissions(conn, methodsMap) {
  if (!methodsMap || typeof methodsMap !== 'object' || Object.keys(methodsMap).length === 0) {
    throw new Error('请至少指定一个浏览器权限项（如 {"page.goto":"allow"}）');
  }
  // 读取服务端支持的有效选项，避免写入无效枚举（例如 page.upload 仅支持 ask/deny）
  const current = await getBrowserPermissions(conn);
  const byKey = new Map(current.methods.map(m => [m.key, m]));
  for (const [k, mode] of Object.entries(methodsMap)) {
    const def = byKey.get(k);
    if (!def) {
      throw new Error(`未知浏览器权限项 "${k}"，可选: ${[...byKey.keys()].join(', ')}`);
    }
    if (def.mode_options.length && !def.mode_options.includes(mode)) {
      throw new Error(`浏览器权限 "${k}" 不支持 "${mode}"（仅支持: ${def.mode_options.join(', ')}）`);
    }
  }
  await conn.call('egress.permissions.connector', {
    connector: 'browser',
    methods: methodsMap,
    actor: 'ui',
  });
  return await getBrowserPermissions(conn);
}

async function resetBrowserPermissions(conn, opts = {}) {
  if (!opts.confirm) throw new Error('重置浏览器权限为默认值请显式传入 confirm=true（CLI: --confirm）');
  await conn.call('egress.permissions.connector.reset', {
    connector: 'browser',
    reason: opts.reason || 'Reset browser permissions via MuseClient',
  });
  return await getBrowserPermissions(conn);
}

async function clearBrowserCookies(conn, opts = {}) {
  if (!opts.confirm) throw new Error('清除云浏览器 Cookie 属于高危操作，请显式传入 confirm=true（CLI: --confirm）');
  return await conn.call('browser.cookies.clear', {
    confirm: true,
    restart_tasks: opts.restartTasks !== false,
  });
}

module.exports = {
  flattenConnectorPermissions,
  getBrowserPermissions,
  setBrowserPermissions,
  resetBrowserPermissions,
  clearBrowserCookies,
};
