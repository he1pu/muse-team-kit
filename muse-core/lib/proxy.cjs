'use strict';
/*
 * 统一网络与代理层（支持账号共享 data/proxy.json、环境变量与显式 CLI 参数）：
 *
 * 解析优先级（高 -> 低）：
 *   1. 显式参数 opts.noProxy / opts.proxy（含 'direct'/'none' 强制直连）
 *   2. 环境变量 MUSE_PROXY
 *   3. 账号共享配置文件 data/proxy.json（按 --data-dir / MUSE_DATA_DIR 自动隔离；文件损坏时直接报错，绝不静默直连泄漏）
 *   4. 默认直连
 */
const fs = require('fs');
const { resolvePaths, writeSecretJson } = require('./paths.cjs');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:153.0) Gecko/20100101 Firefox/153.0';

const proxyAgentCache = new Map();

function isDirectToken(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  return s === 'direct' || s === 'none';
}

function normalizeProxyUrl(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) throw new Error('代理地址不能为空');
  if (isDirectToken(trimmed)) {
    throw new Error('不能把 "direct" 或 "none" 作为代理 URL；如需切回直连，请使用 --no-proxy 或 proxy clear');
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let u;
  try {
    u = new URL(withScheme);
  } catch {
    throw new Error(`无效代理地址: "${trimmed}"`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`暂不支持的代理协议 "${u.protocol}"，仅支持 http:// 或 https://（如 http://127.0.0.1:7890）`);
  }
  if (!u.hostname) throw new Error(`无效代理地址（缺少主机名）: "${trimmed}"`);
  const out = u.toString();
  return u.pathname === '/' && !u.search && !u.hash && out.endsWith('/') ? out.slice(0, -1) : out;
}

function maskProxyUrl(proxyUrl) {
  if (!proxyUrl) return null;
  let u;
  try {
    u = new URL(proxyUrl);
  } catch {
    return String(proxyUrl);
  }
  if (!u.username && !u.password) {
    return `${u.protocol}//${u.host}`;
  }
  const userPart = u.username ? `${u.username}:` : ':';
  return `${u.protocol}//${userPart}***@${u.host}`;
}

function readProxyConfig(opts = {}) {
  const paths = resolvePaths(opts);
  const configPath = paths.PROXY_CONFIG_PATH;
  if (!fs.existsSync(configPath)) {
    return { exists: false, path: configPath, url: null, masked: null, updatedAt: null };
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (e) {
    throw new Error(`代理配置文件损坏 (${configPath}): ${e.message}；请修复或清除该文件后重试（已拒绝静默回退直连）`);
  }
  const candidate = raw && typeof raw === 'object' ? (raw.url ?? raw.proxy) : null;
  if (typeof candidate !== 'string' || !candidate.trim()) {
    throw new Error(`代理配置文件缺少有效 url (${configPath})；请重新设置或清除该文件（已拒绝静默回退直连）`);
  }
  let normalized;
  try {
    normalized = normalizeProxyUrl(candidate);
  } catch (e) {
    throw new Error(`代理配置文件地址非法 (${configPath}): ${e.message}（已拒绝静默回退直连）`);
  }
  return {
    exists: true,
    path: configPath,
    url: normalized,
    masked: maskProxyUrl(normalized),
    updatedAt: raw.updatedAt || null,
  };
}

function setProxyConfig(rawUrl, opts = {}) {
  const url = normalizeProxyUrl(rawUrl);
  const paths = resolvePaths(opts);
  const updatedAt = new Date().toISOString();
  writeSecretJson(paths.PROXY_CONFIG_PATH, { url, updatedAt }, 2);
  return {
    ok: true,
    path: paths.PROXY_CONFIG_PATH,
    url,
    masked: maskProxyUrl(url),
    updatedAt,
  };
}

function clearProxyConfig(opts = {}) {
  const paths = resolvePaths(opts);
  const existed = fs.existsSync(paths.PROXY_CONFIG_PATH);
  if (existed) fs.unlinkSync(paths.PROXY_CONFIG_PATH);
  return {
    ok: true,
    removed: existed,
    path: paths.PROXY_CONFIG_PATH,
  };
}

function resolveProxy(opts = {}) {
  const paths = resolvePaths(opts);
  const configPath = paths.PROXY_CONFIG_PATH;

  if (opts.noProxy === true || opts.proxy === false || (typeof opts.proxy === 'string' && isDirectToken(opts.proxy))) {
    return { url: null, masked: null, source: 'argument', configPath };
  }
  if (typeof opts.proxy === 'string' && opts.proxy.trim()) {
    const url = normalizeProxyUrl(opts.proxy);
    return { url, masked: maskProxyUrl(url), source: 'argument', configPath };
  }

  const rawEnv = (process.env.MUSE_PROXY || '').trim();
  if (rawEnv) {
    if (isDirectToken(rawEnv)) {
      return { url: null, masked: null, source: 'env', configPath };
    }
    const url = normalizeProxyUrl(rawEnv);
    return { url, masked: maskProxyUrl(url), source: 'env', configPath };
  }

  const cfg = readProxyConfig(opts);
  if (cfg.exists) {
    return { url: cfg.url, masked: cfg.masked, source: 'file', configPath };
  }

  return { url: null, masked: null, source: 'direct', configPath };
}

function getProxyAgent(proxyUrl) {
  let agent = proxyAgentCache.get(proxyUrl);
  if (!agent) {
    const undici = require('undici');
    agent = new undici.ProxyAgent(proxyUrl);
    proxyAgentCache.set(proxyUrl, agent);
  }
  return agent;
}

async function fetchWithProxy(input, init = {}, opts = {}) {
  const undici = require('undici');
  const { url: proxyUrl } = resolveProxy(opts);
  if (!proxyUrl) {
    return await undici.fetch(input, init);
  }
  const dispatcher = getProxyAgent(proxyUrl);
  return await undici.fetch(input, { ...init, dispatcher });
}

function installProxy(opts = {}) {
  return resolveProxy(opts).url;
}

function createWS(url, wsOpts = {}, proxyOpts = {}) {
  const WS = require('ws');
  const { url: proxyUrl } = resolveProxy(proxyOpts);
  const defaults = {
    origin: 'https://muse.ai',
    headers: { 'User-Agent': UA },
    perMessageDeflate: false,
  };
  if (proxyUrl) {
    const m = require('https-proxy-agent');
    const HttpsProxyAgent = m.HttpsProxyAgent || m;
    defaults.agent = new HttpsProxyAgent(proxyUrl);
  }
  return new WS(url, { ...defaults, ...wsOpts });
}

let initialProxy = null;
try {
  initialProxy = resolveProxy().url;
} catch {}

if (require.main === module) {
  const args = process.argv.slice(2);
  let dataDir = '';
  let action = '';
  let value = '';
  for (let i = 0; i < args.length; i++) {
    const v = args[i];
    if (v === '--data-dir') dataDir = args[++i] || '';
    else if (v === '--url') value = args[++i] || '';
    else if (v === '--help' || v === '-h') action = 'help';
    else if (!action) action = v;
    else if (!value) value = v;
  }
  if (action === 'help') {
    console.log('用法: node muse-core/lib/proxy.cjs <get|set <url>|clear> [--data-dir <dir>]');
    process.exit(0);
  }
  const opts = dataDir ? { dataDir } : {};
  try {
    let res;
    if (!action || action === 'get' || action === 'status') {
      const eff = resolveProxy(opts);
      const fileCfg = readProxyConfig(opts);
      const rawEnv = (process.env.MUSE_PROXY || '').trim();
      res = {
        proxy: eff.masked || 'direct',
        source: eff.source,
        config_path: eff.configPath,
        file_proxy: fileCfg.masked || null,
        env_proxy: rawEnv ? (isDirectToken(rawEnv) ? 'direct' : maskProxyUrl(normalizeProxyUrl(rawEnv))) : null,
      };
    } else if (action === 'set') {
      const saved = setProxyConfig(value, opts);
      const eff = resolveProxy(opts);
      res = {
        ok: true,
        config_path: saved.path,
        file_proxy: saved.masked,
        effective_proxy: eff.masked || 'direct',
        effective_source: eff.source,
      };
      if (eff.source === 'env') {
        res.warning = `当前环境变量 MUSE_PROXY 正在覆盖共享配置文件 (${saved.path})`;
      }
    } else if (action === 'clear' || action === 'off' || action === 'direct') {
      const cleared = clearProxyConfig(opts);
      const eff = resolveProxy(opts);
      res = {
        ok: true,
        removed: cleared.removed,
        config_path: cleared.path,
        effective_proxy: eff.masked || 'direct',
        effective_source: eff.source,
      };
      if (eff.source === 'env') {
        res.warning = `已清除共享配置，但当前环境变量 MUSE_PROXY 仍生效`;
      }
    } else {
      throw new Error(`未知子命令 "${action}"（支持 get / set <url> / clear）`);
    }
    console.log(JSON.stringify(res, null, 2));
  } catch (e) {
    console.error(JSON.stringify({ ok: false, error: e.message }));
    process.exit(1);
  }
}

module.exports = {
  PROXY: initialProxy,
  UA,
  normalizeProxyUrl,
  maskProxyUrl,
  readProxyConfig,
  setProxyConfig,
  clearProxyConfig,
  resolveProxy,
  fetchWithProxy,
  installProxy,
  createWS,
};
