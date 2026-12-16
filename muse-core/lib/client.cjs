'use strict';
/*
 * muse.ai 多路复用 Noise RPC + NDJSON 流式客户端 + 站内 REST/tRPC 公共封装
 *
 * 设计要点：
 *   - 单个 WebSocket 连接按 streamId 分发帧，天然支持同时跑订阅流与并发 RPC；
 *   - 支持 3 种调用模式：call()（单响应 JSON）、stream()（NDJSON 事件流）、download()（二进制流如 dyi.export）；
 *   - 会话 cookie（hatch_sess）与 vmId 缓存均通过 resolvePaths(opts) 定位，天然支持单账号共享与多账号隔离。
 */
const fs = require('fs');
const crypto = require('crypto');
const { StringDecoder } = require('string_decoder');
const { resolveProxy, fetchWithProxy, createWS, UA } = require('./proxy.cjs');
const { resolvePaths, writeSecretJson } = require('./paths.cjs');
const { NoiseXXInitiator, NoiseTransport, te, pbBytes, pbConcatFields } = require('./noise.cjs');
const { ROUTES } = require('./routes.cjs');

const APP_ID = 'hatch-web';
const LB = 'hatch.metaaivm.com';

const BROWSER_HDR = {
  'User-Agent': UA,
  'Accept': '*/*',
  'Accept-Language': 'zh-CN,zh;q=0.9,en-US;q=0.6,en;q=0.5',
  'Referer': 'https://muse.ai/',
  'Origin': 'https://muse.ai',
  'Sec-Fetch-Dest': 'empty',
  'Sec-Fetch-Mode': 'cors',
  'Sec-Fetch-Site': 'same-origin',
  'Content-Type': 'application/json',
};

function readHatchSessHeader(cookiePath) {
  const list = JSON.parse(fs.readFileSync(cookiePath, 'utf8'));
  const hdr = list
    .filter(c => c && c.name === 'hatch_sess' && c.value)
    .map(c => `${c.name}=${c.value}`)
    .join('; ');
  if (!hdr) throw new Error('cookies.json 缺少有效的 hatch_sess');
  return hdr;
}

function rollCookiesFromResponse(res, cookiePath) {
  try {
    const scs = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    const vals = scs
      .map(sc => /^hatch_sess=([^;]+)/.exec(sc))
      .filter(Boolean)
      .map(m => m[1])
      .filter(v => v && v.length > 10);
    if (!vals.length) return false;
    let list = [];
    try {
      const parsed = JSON.parse(fs.readFileSync(cookiePath, 'utf8'));
      if (Array.isArray(parsed)) list = parsed;
    } catch {}
    let found = false;
    for (const c of list) {
      if (c && c.name === 'hatch_sess') {
        c.value = vals[vals.length - 1];
        found = true;
      }
    }
    if (!found) list.push({ name: 'hatch_sess', value: vals[vals.length - 1], domain: '.muse.ai', path: '/' });
    writeSecretJson(cookiePath, list, 1);
    return true;
  } catch {
    return false;
  }
}

async function fetchMuseApi(apiPath, opts = {}) {
  const paths = resolvePaths(opts);
  const method = opts.method || 'GET';
  const headers = {
    ...BROWSER_HDR,
    Cookie: readHatchSessHeader(paths.COOKIE_PATH),
    ...(opts.headers || {}),
  };
  const init = { method, headers };
  if (opts.body !== undefined && method !== 'GET') {
    init.body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
  }
  const res = await fetchWithProxy('https://muse.ai' + apiPath, init, opts);
  rollCookiesFromResponse(res, paths.COOKIE_PATH);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (opts.allowHttpError) {
    return { ok: res.ok, status: res.status, json, text };
  }
  if (!res.ok) {
    throw new Error(`${apiPath} HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  return json !== null ? json : text;
}

async function trpcMutation(procedure, input, opts = {}) {
  return await fetchMuseApi('/api/hatch/trpc/' + encodeURIComponent(procedure), {
    ...opts,
    method: 'POST',
    body: input ?? {},
  });
}

function parseFlightActionResponse(text) {
  const lines = String(text || '').split('\n').filter(Boolean);
  for (const line of lines) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const prefix = line.slice(0, colon);
    if (prefix === '0') continue;
    const body = line.slice(colon + 1);
    try {
      return JSON.parse(body);
    } catch {}
  }
  return null;
}

const discoveredActionIds = new Map();

async function discoverServerActionId(actionName, cookieHeader, opts = {}) {
  const htmlRes = await fetchWithProxy('https://muse.ai/', {
    headers: { 'User-Agent': UA, Accept: 'text/html', Cookie: cookieHeader },
  }, opts);
  const html = await htmlRes.text();
  const chunks = [...new Set([...html.matchAll(/\/_next\/static\/immutable\/chunks\/[^"'\s\\]+\.js/g)].map(m => m[0]))];
  const re = new RegExp(`"([0-9a-f]{40,})"[^)]{0,80}"${actionName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`);
  for (let i = 0; i < chunks.length; i += 12) {
    const found = await Promise.all(chunks.slice(i, i + 12).map(async (c) => {
      try {
        const js = await (await fetchWithProxy('https://muse.ai' + c, { headers: { 'User-Agent': UA } }, opts)).text();
        if (!js.includes(actionName)) return null;
        const m = re.exec(js);
        return m ? m[1] : null;
      } catch {
        return null;
      }
    }));
    const hit = found.find(Boolean);
    if (hit) return hit;
  }
  return null;
}

async function callServerAction(actionId, args = [], opts = {}) {
  const paths = resolvePaths(opts);
  const cookie = readHatchSessHeader(paths.COOKIE_PATH);
  const pagePath = opts.pagePath || '/';
  const invoke = async (id) => {
    const res = await fetchWithProxy('https://muse.ai' + pagePath, {
      method: 'POST',
      headers: {
        ...BROWSER_HDR,
        Accept: 'text/x-component',
        'Content-Type': 'text/plain;charset=UTF-8',
        Referer: 'https://muse.ai' + pagePath,
        'Next-Action': id,
        Cookie: cookie,
        ...(opts.headers || {}),
      },
      body: JSON.stringify(args),
    });
    rollCookiesFromResponse(res, paths.COOKIE_PATH);
    const text = await res.text();
    return { status: res.status, ok: res.ok, text, parsed: parseFlightActionResponse(text) };
  };

  const cachedId = (opts.actionName && discoveredActionIds.get(opts.actionName)) || actionId;
  let r = await invoke(cachedId);
  if ((!r.ok || r.parsed === null) && opts.actionName) {
    const freshId = await discoverServerActionId(opts.actionName, cookie, opts);
    if (freshId && freshId !== cachedId) {
      discoveredActionIds.set(opts.actionName, freshId);
      r = await invoke(freshId);
    }
  }
  if (!r.ok) throw new Error(`server action ${opts.actionName || cachedId} HTTP ${r.status}: ${r.text.slice(0, 300)}`);
  if (r.parsed === null) throw new Error(`server action ${opts.actionName || cachedId} 返回格式无法解析: ${r.text.slice(0, 300)}`);
  return r.parsed;
}

async function discoverVm(opts = {}) {
  const paths = resolvePaths(opts);
  const explicitId = opts.vmId || process.env.MUSE_VM_ID || null;
  if (explicitId) return { vmId: explicitId, vmName: opts.vmName || explicitId };

  if (!opts.refreshVm) {
    try {
      const c = JSON.parse(fs.readFileSync(paths.VM_CONFIG_PATH, 'utf8'));
      if (c && c.vmId) return { vmId: c.vmId, vmName: c.vmName || c.vmId };
    } catch {}
  }

  const j = await fetchMuseApi('/api/session', opts);
  const vms = Array.isArray(j.vms) ? j.vms : [];
  const pick = vms.find(v => v && v.is_preferred) || vms[0] || (j.vm_id ? { vm_id: j.vm_id, name: j.vm_name } : null);
  if (!pick || !pick.vm_id) {
    throw new Error('vmId auto-discovery: /api/session 未返回可用 VM（可在 muse-config.json 指定 {"vmId":"..."}）');
  }
  const vm = { vmId: pick.vm_id, vmName: pick.name || pick.vm_name || pick.vm_id };
  try { writeSecretJson(paths.VM_CONFIG_PATH, vm, 2); } catch {}
  return vm;
}

async function mintToken(opts = {}) {
  const paths = resolvePaths(opts);
  const vm = opts.vm || await discoverVm(opts);
  const vmAddress = `https://${vm.vmId}.metaaivm.com/`;

  let res;
  let txt = '';
  for (let i = 1; i <= 5; i++) {
    res = await fetchWithProxy('https://muse.ai/api/hatch/token', {
      method: 'POST',
      headers: { ...BROWSER_HDR, Cookie: readHatchSessHeader(paths.COOKIE_PATH) },
      body: JSON.stringify({ vmAddress, vmName: vm.vmName }),
    }, opts);
    txt = await res.text();
    if (res.ok) break;
    if (res.status === 403 && i < 5) {
      await new Promise(r => setTimeout(r, 1200));
      continue;
    }
    break;
  }
  if (!res.ok) throw new Error(`token ${res.status}: ${txt.slice(0, 300)}`);
  const j = JSON.parse(txt);
  rollCookiesFromResponse(res, paths.COOKIE_PATH);
  writeSecretJson(paths.TOKEN_PATH, { mintedAt: Date.now(), vmId: vm.vmId, body: j }, 2);
  return { ...j, vm };
}

function buildWsUrl(vmId, token, notaryToken) {
  const q = new URLSearchParams();
  q.set('vm_id', vmId);
  q.set('auth_token', token);
  if (notaryToken) q.set('notary_token', notaryToken);
  q.set('app_id', APP_ID);
  q.set('request_id', crypto.randomUUID());
  return `wss://${LB}/v1/noise?${q.toString()}`;
}

function appendQuery(p, params) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null) continue;
    q.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  }
  const s = q.toString();
  return s ? p + '?' + s : p;
}

function buildRequest(route, params = {}, extraHeaders = []) {
  let p = route.path;
  const rest = { ...params };
  p = p.replace(/\{([^}]+)\}/g, (_, k) => {
    const v = rest[k];
    if (v === undefined || v === null || v === '') throw new Error('missing path param: ' + k);
    delete rest[k];
    return encodeURIComponent(String(v));
  });

  const isGet = route.m === 'GET';
  const headers = [
    { key: 'x-request-id', value: crypto.randomUUID() },
    { key: 'x-app-id', value: APP_ID },
    { key: 'Accept-Language', value: 'zh-CN' },
    { key: 'Accept-Encoding', value: 'identity' },
    ...extraHeaders,
  ];

  const reqPath = isGet ? appendQuery(p, rest) : p;
  let body = new Uint8Array(0);
  if (!isGet && !route.emptyBody) {
    body = te.encode(JSON.stringify(rest));
    headers.unshift({ key: 'Content-Type', value: 'application/json' });
  }
  return { httpMethod: route.m, path: reqPath, body, service: route.svc || 'daemon', headers };
}

function parseRpcPayload(raw, status) {
  let parsed = raw;
  try { parsed = JSON.parse(raw); } catch {}
  if (parsed && typeof parsed === 'object' && parsed.ok === true && 'result' in parsed) {
    return parsed.result;
  }
  if (parsed && typeof parsed === 'object' && parsed.error) {
    const err = new Error('rpc error: ' + (typeof parsed.error === 'string' ? parsed.error : JSON.stringify(parsed.error).slice(0, 400)));
    err.rpcError = parsed.error;
    err.httpStatus = status;
    throw err;
  }
  if (status && status >= 400) {
    const err = new Error(`rpc http ${status}: ${raw.slice(0, 400)}`);
    err.httpStatus = status;
    err.raw = parsed;
    throw err;
  }
  return parsed;
}

class MuseConnection {
  constructor(ws, transport, vm, opts = {}) {
    this.ws = ws;
    this.transport = transport;
    this.vm = vm;
    this.opts = opts;
    this.closed = false;
    this.streams = new Map();

    this.ws.onmessage = (ev) => this._onMessage(ev);
    this.ws.onclose = () => this._onClose(new Error('ws closed'));
    this.ws.onerror = () => this._onClose(new Error('ws error'));
  }

  _onMessage(ev) {
    if (!(ev.data instanceof ArrayBuffer)) return;
    let msg;
    try {
      msg = this.transport.decryptFrame(new Uint8Array(ev.data));
    } catch (e) {
      this._onClose(e);
      return;
    }
    if (!msg) return;
    const key = msg.streamId.toString();
    const handler = this.streams.get(key);
    if (!handler) return;
    handler.onFrame(msg);
  }

  _onClose(err) {
    if (this.closed) return;
    this.closed = true;
    for (const [key, handler] of this.streams.entries()) {
      this.streams.delete(key);
      handler.onClose(err);
    }
  }

  close() {
    this.closed = true;
    try { this.ws.close(); } catch {}
    for (const [key, handler] of this.streams.entries()) {
      this.streams.delete(key);
      handler.onClose(new Error('connection closed'));
    }
  }

  async call(method, params = {}, opts = {}) {
    const route = ROUTES[method];
    if (!route) throw new Error('unknown RPC method: ' + method);
    return await this.callRoute(route, params, opts);
  }

  async callRoute(route, params = {}, opts = {}) {
    if (this.closed) throw new Error('connection is closed');
    const req = buildRequest(route, params, opts.headers);
    const { streamId, frames } = this.transport.encryptHttpRequest(req);
    const key = streamId.toString();
    const timeoutMs = opts.timeoutMs ?? 25000;

    return await new Promise((resolve, reject) => {
      const acc = [];
      let status = 200;
      const timer = setTimeout(() => {
        this.streams.delete(key);
        reject(new Error(`rpc timeout (${timeoutMs}ms) for ${route.m} ${route.path}`));
      }, timeoutMs);

      const finish = (err, value) => {
        clearTimeout(timer);
        this.streams.delete(key);
        if (err) reject(err);
        else resolve(value);
      };

      this.streams.set(key, {
        onFrame: (msg) => {
          if (msg.type === 'response') {
            status = msg.status || 200;
            if (msg.body && msg.body.length) acc.push(Buffer.from(msg.body));
            if (msg.endBody) {
              try {
                finish(null, parseRpcPayload(Buffer.concat(acc).toString('utf8'), status));
              } catch (e) {
                finish(e);
              }
            }
          } else if (msg.type === 'bodyChunk') {
            if (msg.data && msg.data.length) acc.push(Buffer.from(msg.data));
            if (msg.endBody) {
              try {
                finish(null, parseRpcPayload(Buffer.concat(acc).toString('utf8'), status));
              } catch (e) {
                finish(e);
              }
            }
          } else if (msg.type === 'reset') {
            finish(new Error('stream reset'));
          }
        },
        onClose: (err) => finish(err),
      });

      for (const f of frames) this.ws.send(f);
    });
  }

  /*
   * NDJSON 订阅流（chat.stream / chat.subscribe / chat.stream_events）
   * 返回 { streamId, ackPromise, done, stop() }
   */
  openStream(method, params = {}, onEvent = () => {}, opts = {}) {
    if (this.closed) throw new Error('connection is closed');
    const route = ROUTES[method];
    if (!route) throw new Error('unknown RPC method: ' + method);
    const req = buildRequest(route, params, opts.headers);
    const { streamId, frames } = this.transport.encryptHttpRequest(req);
    const key = streamId.toString();
    const ackTimeoutMs = opts.ackTimeoutMs ?? 30000;

    let resolveAck, rejectAck;
    const ackPromise = new Promise((res, rej) => { resolveAck = res; rejectAck = rej; });
    let resolveDone, rejectDone;
    const done = new Promise((res, rej) => { resolveDone = res; rejectDone = rej; });

    let ackSettled = false;
    let finished = false;
    let status = 200;
    let headers = [];
    const decoder = new StringDecoder('utf8');
    let lineBuf = '';
    const errChunks = [];

    const settleAck = (err, val) => {
      if (ackSettled) return;
      ackSettled = true;
      clearTimeout(ackTimer);
      if (err) rejectAck(err);
      else resolveAck(val);
    };

    const finishStream = (err, summary) => {
      if (finished) return;
      finished = true;
      clearTimeout(ackTimer);
      this.streams.delete(key);
      if (err) {
        settleAck(err);
        rejectDone(err);
      } else {
        settleAck(null, summary || { status, headers });
        resolveDone(summary || { status, headers });
      }
    };

    const ackTimer = setTimeout(() => {
      finishStream(new Error(`stream ack timeout (${ackTimeoutMs}ms) for ${method}`));
    }, ackTimeoutMs);

    const handleLine = (rawLine) => {
      const line = rawLine.trim();
      if (!line) return;
      let obj;
      try { obj = JSON.parse(line); } catch { obj = { raw: line }; }

      if (!ackSettled) {
        const isExplicitAck = obj && typeof obj === 'object' && (
          obj.ok === true ||
          obj.subscribed === true ||
          (obj.type === 'res' && obj.status === 'ok')
        );
        if (isExplicitAck) {
          settleAck(null, obj.result !== undefined ? obj.result : obj);
          return;
        }
        if (obj && typeof obj === 'object' && obj.error) {
          finishStream(new Error('stream error: ' + JSON.stringify(obj.error).slice(0, 400)));
          return;
        }
        // 首行即业务事件：隐式 ack，并照常派发事件
        settleAck(null, { status, headers, implicitAck: true });
      }
      try {
        onEvent(obj);
      } catch (e) {
        finishStream(e);
      }
    };

    const feedBytes = (bytes) => {
      if (!bytes || !bytes.length) return;
      if (status >= 400) {
        errChunks.push(Buffer.from(bytes));
        return;
      }
      lineBuf += decoder.write(Buffer.from(bytes));
      let idx;
      while ((idx = lineBuf.indexOf('\n')) >= 0) {
        const line = lineBuf.slice(0, idx);
        lineBuf = lineBuf.slice(idx + 1);
        handleLine(line);
      }
    };

    const flushAndEnd = () => {
      if (status >= 400) {
        const errText = Buffer.concat(errChunks).toString('utf8');
        finishStream(new Error(`stream http ${status}: ${errText.slice(0, 400)}`));
        return;
      }
      lineBuf += decoder.end();
      if (lineBuf.trim()) handleLine(lineBuf);
      lineBuf = '';
      finishStream(null, { status, headers, ended: true });
    };

    this.streams.set(key, {
      onFrame: (msg) => {
        if (msg.type === 'response') {
          status = msg.status || 200;
          headers = msg.headers || [];
          if (status >= 200 && status < 300 && opts.ackOnResponseMeta) {
            settleAck(null, { status, headers });
          }
          feedBytes(msg.body);
          if (msg.endBody) flushAndEnd();
        } else if (msg.type === 'bodyChunk') {
          feedBytes(msg.data);
          if (msg.endBody) flushAndEnd();
        } else if (msg.type === 'reset') {
          finishStream(null, { status, headers, reset: true });
        }
      },
      onClose: (err) => {
        if (finished) return;
        finishStream(err);
      },
    });

    for (const f of frames) this.ws.send(f);

    const stop = () => {
      if (finished) return;
      try {
        const resetFrames = this.transport.encryptStreamReset(streamId, req.service);
        for (const f of resetFrames) this.ws.send(f);
      } catch {}
      finishStream(null, { status, headers, stopped: true });
    };

    return { streamId, ack: ackPromise, done, stop };
  }

  /*
   * 二进制下载流（如 dyi.export 导出 zip）
   */
  async download(method, params = {}, opts = {}) {
    if (this.closed) throw new Error('connection is closed');
    const route = ROUTES[method];
    if (!route) throw new Error('unknown RPC method: ' + method);
    const req = buildRequest(route, params, opts.headers);
    const { streamId, frames } = this.transport.encryptHttpRequest(req);
    const key = streamId.toString();
    const timeoutMs = opts.timeoutMs ?? 120000;

    return await new Promise((resolve, reject) => {
      let status = 200;
      let headers = [];
      const chunks = [];
      let bytesWritten = 0;
      const outStream = opts.outputPath ? fs.createWriteStream(opts.outputPath, { mode: 0o600 }) : null;

      const timer = setTimeout(() => {
        this.streams.delete(key);
        if (outStream) try { outStream.destroy(); } catch {}
        reject(new Error(`download timeout (${timeoutMs}ms) for ${method}`));
      }, timeoutMs);

      const finish = (err) => {
        clearTimeout(timer);
        this.streams.delete(key);
        if (err) {
          if (outStream) try { outStream.destroy(); } catch {}
          reject(err);
          return;
        }
        if (status >= 400) {
          const text = Buffer.concat(chunks).toString('utf8');
          if (outStream) try { outStream.destroy(); } catch {}
          reject(new Error(`download http ${status}: ${text.slice(0, 400)}`));
          return;
        }
        if (outStream) {
          outStream.end(() => resolve({ status, headers, bytesWritten, outputPath: opts.outputPath }));
        } else {
          resolve({ status, headers, bytesWritten, buffer: Buffer.concat(chunks) });
        }
      };

      const push = (buf) => {
        if (!buf || !buf.length) return;
        const b = Buffer.from(buf);
        bytesWritten += b.length;
        if (outStream && status < 400) outStream.write(b);
        else chunks.push(b);
      };

      this.streams.set(key, {
        onFrame: (msg) => {
          if (msg.type === 'response') {
            status = msg.status || 200;
            headers = msg.headers || [];
            push(msg.body);
            if (msg.endBody) finish(null);
          } else if (msg.type === 'bodyChunk') {
            push(msg.data);
            if (msg.endBody) finish(null);
          } else if (msg.type === 'reset') {
            finish(new Error('download stream reset'));
          }
        },
        onClose: (err) => finish(err),
      });

      for (const f of frames) this.ws.send(f);
    });
  }
}

async function wakeVm(opts = {}) {
  const vm = opts.vm || await discoverVm(opts);
  return await fetchMuseApi('/api/hatch/vm/wake', {
    ...opts,
    method: 'POST',
    body: { vm_id: vm.vmId },
  });
}

async function openNoiseConnection(vm, cred, opts = {}) {
  const url = buildWsUrl(vm.vmId, cred.token, cred.notary_token || null);
  const ws = createWS(url, {}, opts);
  ws.binaryType = 'arraybuffer';

  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('ws connect timeout')), opts.connectTimeoutMs ?? 15000);
    ws.onopen = () => { clearTimeout(t); res(); };
    ws.onerror = (ev) => {
      clearTimeout(t);
      const detail = (ev && (ev.message || (ev.error && ev.error.message))) || 'unknown';
      rej(new Error('ws error: ' + detail));
    };
    ws.onclose = (ev) => {
      clearTimeout(t);
      rej(new Error(`ws closed before open (code=${ev && ev.code} reason=${ev && ev.reason || ''})`));
    };
  });

  const nextFrame = () => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('handshake timeout')), 10000);
    ws.onmessage = (ev) => { clearTimeout(t); ws.onmessage = null; resolve(new Uint8Array(ev.data)); };
    ws.onclose = () => { clearTimeout(t); reject(new Error('ws closed during handshake')); };
  });

  const xx = new NoiseXXInitiator();
  xx.initialize();
  const nonce = crypto.randomBytes(32);
  const p1 = pbConcatFields([pbBytes(1, nonce)]);
  ws.send(xx.writeMessage1(p1));
  const m2 = await nextFrame();
  xx.readMessage2(m2);
  ws.send(xx.writeMessage3(new Uint8Array(0)));
  const { send, recv } = xx.split();
  const transport = new NoiseTransport(send, recv);
  return new MuseConnection(ws, transport, vm, opts);
}

async function connect(opts = {}) {
  resolveProxy(opts);
  const vm = await discoverVm(opts);
  const cred = await mintToken({ ...opts, vm });
  try {
    return await openNoiseConnection(vm, cred, opts);
  } catch (e) {
    // 休眠中的 VM 首次连接会返回 502/503：自动调用官方 /api/hatch/vm/wake 唤醒后重试
    if (opts.autoWake !== false && /\b(502|503|504)\b/.test(String(e.message))) {
      await wakeVm({ ...opts, vm });
      const maxWait = opts.wakeRetries ?? 8;
      let lastErr = e;
      for (let i = 0; i < maxWait; i++) {
        await new Promise(r => setTimeout(r, 2500));
        try {
          return await openNoiseConnection(vm, cred, opts);
        } catch (e2) {
          lastErr = e2;
          if (!/\b(502|503|504)\b/.test(String(e2.message))) throw e2;
        }
      }
      throw lastErr;
    }
    throw e;
  }
}

async function withConnection(opts, fn) {
  const conn = await connect(opts);
  try {
    return await fn(conn);
  } finally {
    conn.close();
  }
}

module.exports = {
  MuseConnection,
  ROUTES,
  connect,
  withConnection,
  discoverVm,
  mintToken,
  fetchMuseApi,
  trpcMutation,
  callServerAction,
  parseFlightActionResponse,
  wakeVm,
  buildRequest,
  parseRpcPayload,
  appendQuery,
};
