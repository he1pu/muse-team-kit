'use strict';
/*
 * 统一路径解析与安全文件写入
 *
 * 默认布局（与 muse-core/ 平级的父目录下）：
 *   data/  共享持久化会话、凭据、VM 缓存、策略与熔断标记（700 目录，敏感文件 600）
 *   log/   守护进程与审批日志（700 目录）
 *
 * 独立部署（如仅放 muse-core/ + MuseClient/ 或 muse-core/ + MuseAutoApprove/）与
 * 联合部署（三目录同根）天然共用同一约定；多账号隔离时设置 MUSE_DATA_DIR / MUSE_LOG_DIR 即可。
 */
const fs = require('fs');
const path = require('path');

const CORE_DIR = path.resolve(__dirname, '..');
const DEFAULT_ROOT_DIR = path.resolve(CORE_DIR, '..');

function resolvePaths(opts = {}) {
  const dataDir = path.resolve(opts.dataDir || process.env.MUSE_DATA_DIR || path.join(DEFAULT_ROOT_DIR, 'data'));
  const logDir = path.resolve(opts.logDir || process.env.MUSE_LOG_DIR || path.join(DEFAULT_ROOT_DIR, 'log'));
  return {
    CORE_DIR,
    ROOT_DIR: DEFAULT_ROOT_DIR,
    DATA_DIR: dataDir,
    LOG_DIR: logDir,

    CRED_PATH: path.join(dataDir, 'credentials.json'),
    COOKIE_PATH: path.join(dataDir, 'cookies.json'),
    OTP_STATE_PATH: path.join(dataDir, 'otp-state.json'),
    VM_CONFIG_PATH: path.join(dataDir, 'muse-config.json'),
    TOKEN_PATH: path.join(dataDir, 'token-last.json'),
    POLICY_PATH: path.join(dataDir, 'policy.json'),
    PROXY_CONFIG_PATH: path.join(dataDir, 'proxy.json'),
    LOGIN_BLOCKED_PATH: path.join(dataDir, 'LOGIN_BLOCKED'),
    LOGIN_ATTEMPTS_PATH: path.join(dataDir, 'login-attempts.json'),
    DAEMON_PID_PATH: path.join(dataDir, 'muse-daemon.pid'),
    DAEMON_STOP_PATH: path.join(dataDir, 'muse-daemon.stop'),

    DAEMON_LOG_PATH: path.join(logDir, 'daemon-log.ndjson'),
    AUTO_APPROVE_LOG_PATH: path.join(logDir, 'auto-approve-log.ndjson'),
    CONSOLE_LOG_PATH: path.join(logDir, 'muse-console.log'),
  };
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function writeSecretJson(filePath, data, spaces = 2) {
  ensureDir(path.dirname(filePath));
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  const content = JSON.stringify(data, null, spaces) + '\n';
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
  try { fs.chmodSync(filePath, 0o600); } catch {}
}

module.exports = {
  CORE_DIR,
  DEFAULT_ROOT_DIR,
  resolvePaths,
  ensureDir,
  writeSecretJson,
};
