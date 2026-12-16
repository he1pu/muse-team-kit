'use strict';
/*
 * 统一网络与代理层：
 *   - 未设 MUSE_PROXY      -> 直连
 *   - 设置 MUSE_PROXY=<url> -> HTTP/fetch 与 WebSocket 统一走该代理
 */
const RAW_PROXY = (process.env.MUSE_PROXY || '').trim();
const PROXY = RAW_PROXY
  ? (/^[a-z][a-z0-9+.-]*:\/\//i.test(RAW_PROXY) ? RAW_PROXY : 'http://' + RAW_PROXY)
  : null;

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:153.0) Gecko/20100101 Firefox/153.0';

let proxyInstalled = false;

function installProxy() {
  if (proxyInstalled) return PROXY;
  const undici = require('undici');
  if (PROXY) undici.setGlobalDispatcher(new undici.ProxyAgent(PROXY));
  globalThis.fetch = (input, init) => undici.fetch(input, init);
  proxyInstalled = true;
  return PROXY;
}

function createWS(url, opts = {}) {
  const WS = require('ws');
  const defaults = {
    origin: 'https://muse.ai',
    headers: { 'User-Agent': UA },
    perMessageDeflate: false,
  };
  if (PROXY) {
    const m = require('https-proxy-agent');
    const HttpsProxyAgent = m.HttpsProxyAgent || m;
    defaults.agent = new HttpsProxyAgent(PROXY);
  }
  return new WS(url, { ...defaults, ...opts });
}

module.exports = { PROXY, UA, installProxy, createWS };
