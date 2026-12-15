'use strict';
/*
 * muse.ai 登录库 (v2.1)：同时支持「邮箱 + 密码」与「纯邮箱 OTP 验证码」
 *
 * 凭据来源优先级（密码登录 resolveCredentials）：
 *   1) 环境变量 MUSE_USER / MUSE_PASSWORD（MUSE_EMAIL 也可当邮箱用）
 *   2) data/credentials.json  { "email": "...", "password": "..." }
 *   两处都没有时抛 code=NO_CREDENTIALS 的友好错误（调用方负责提示用户）。
 *
 * 密码登录链路（保留原逻辑）：
 *   POST /api/auth/native/restart                     -> csrf_token + password_encryption + cookie 组
 *   POST /api/auth/native/send-otp {contact_point}    -> 发送验证码邮件（密码路径无需读码）
 *   POST /api/auth/native/confirm-password {password} -> 200 {redirect_to, auth_meta_session} + Set-Cookie hatch_sess
 *
 * 无密码邮箱 OTP 登录链路（两段式，适配 Muse Agent 经用户许可后读 Gmail）：
 *   1) --otp-start [--email <addr>]                   -> restart + send-otp，保存状态到 data/otp-state.json (600)
 *   2) --otp-finish (--code <otp> | MUSE_OTP | --code-stdin) [--account-id <id>]
 *                                                     -> confirm-otp (必要时 select-account) -> 写入 data/cookies.json (600)
 */
const fs = require('fs');
const crypto = require('crypto');
const { installProxy } = require('./proxy.cjs');
installProxy();
let sodi = null;
try { sodi = require('sodium-native'); } catch { /* 缺失时在 buildBlob 里给出明确错误 */ }
const { webcrypto, randomBytes } = require('crypto');

const paths = require('./paths.cjs');
const CRED_PATH = paths.CRED_PATH;
const COOKIE_PATH = paths.COOKIE_PATH;
const OTP_STATE_PATH = paths.OTP_STATE_PATH;
const OTP_STATE_TTL_MS = 20 * 60 * 1000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:153.0) Gecko/20100101 Firefox/153.0';

function writeSecretJson(filePath, data, spaces = 2) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, spaces), { mode: 0o600 });
  try { fs.chmodSync(filePath, 0o600); } catch {}
}

function readCredentialFile() {
  if (!fs.existsSync(CRED_PATH)) return { found: false, email: '', password: '' };
  try {
    const j = JSON.parse(fs.readFileSync(CRED_PATH, 'utf8'));
    return { found: true, email: j.email || j.username || '', password: j.password || '' };
  } catch {
    return { found: false, email: '', password: '' };
  }
}

/* 凭据解析：env 优先 -> credentials.json；都缺失时抛 NO_CREDENTIALS */
function resolveCredentials(opts = {}) {
  const envE = process.env.MUSE_USER || process.env.MUSE_EMAIL || '';
  const envP = process.env.MUSE_PASSWORD || '';
  const fileCred = readCredentialFile();
  const email = opts.email || envE || fileCred.email;
  const password = opts.password || envP || fileCred.password;
  let source;
  if (opts.email || opts.password) source = 'argument';
  else if (envE && envP) source = 'env';
  else if (fileCred.email && fileCred.password) source = 'file';
  else source = 'mixed';
  if (!email || !password) {
    const e = new Error(
      '缺少登录凭据，无法自动登录。请任选其一配置后重试：\n' +
      '  [A] 设置环境变量（推荐）:  MUSE_USER=你的邮箱   MUSE_PASSWORD=你的密码\n' +
      '  [B] 创建文件 ' + CRED_PATH + '\n' +
      '      内容: {"email":"你的邮箱","password":"你的密码"}\n' +
      '  [C] 无密码邮箱验证码登录:  node work/login-lib.cjs --otp-start --email 你的邮箱\n' +
      (fileCred.found ? '  ⚠ 检测到 credentials.json 但 email/password 字段不完整\n' : '') +
      (envE || envP ? '  ⚠ 检测到环境变量但 MUSE_USER / MUSE_PASSWORD 不完整\n' : '')
    );
    e.code = 'NO_CREDENTIALS';
    throw e;
  }
  return { email, password, source };
}

/* OTP 邮箱解析：无需密码，支持参数 / 环境变量 / credentials.json 里的 email */
function resolveOtpEmail(opts = {}) {
  const envE = process.env.MUSE_USER || process.env.MUSE_EMAIL || '';
  const fileCred = readCredentialFile();
  const email = String(opts.email || envE || fileCred.email || '').trim();
  if (!email) {
    const e = new Error('缺少邮箱地址：请传 --email <你的邮箱>，或设置环境变量 MUSE_USER / MUSE_EMAIL');
    e.code = 'NO_EMAIL';
    throw e;
  }
  return email;
}

async function buildBlob(password, pk, keyId, ts) {
  if (!sodi) throw new Error('sodium-native 未安装（npm i sodium-native），无法构造密码信封');
  const t = String(pk).trim();
  const pkBytes = Buffer.from(t, /^[0-9a-fA-F]{64}$/.test(t) ? 'hex' : 'base64');
  if (pkBytes.length !== 32) throw new Error('bad server pubkey len ' + pkBytes.length);
  const aesKey = randomBytes(32);
  const seal = Buffer.alloc(32 + sodi.crypto_box_SEALBYTES);
  sodi.crypto_box_seal(seal, aesKey, pkBytes);
  const key = await webcrypto.subtle.importKey('raw', aesKey, 'AES-GCM', false, ['encrypt']);
  const ct = Buffer.from(await webcrypto.subtle.encrypt(
    { name: 'AES-GCM', iv: new Uint8Array(12), additionalData: Buffer.from(String(ts), 'utf8'), tagLength: 128 },
    key, Buffer.from(password, 'utf8')));
  const tag = ct.subarray(ct.length - 16), body = ct.subarray(0, ct.length - 16);
  const h = Buffer.alloc(4 + seal.length + 16 + body.length);
  h[0] = 1; h[1] = keyId & 0xff; h[2] = seal.length & 0xff; h[3] = (seal.length >> 8) & 0xff;
  seal.copy(h, 4); tag.copy(h, 4 + seal.length); body.copy(h, 4 + seal.length + 16);
  return `#PWD_BROWSER:5:${ts}:${Buffer.from(h).toString('base64')}`;
}

function createAuthHttpClient(initialJarEntries = [], waterfallId = crypto.randomUUID()) {
  const jar = new Map(initialJarEntries);
  const jarHeader = () => [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  const jarUpdate = (sets) => {
    for (const sc of sets) {
      const m = /^([^=]+)=([^;]*)/.exec(sc);
      if (!m) continue;
      const n = m[1].trim(), v = m[2];
      if (/expires=Thu, 01 Jan 1970/i.test(sc)) jar.delete(n);
      else jar.set(n, v);
    }
  };

  async function call(p, body, extra = {}) {
    let res, lastErr;
    for (let i = 1; i <= 6; i++) {
      try {
        res = await fetch('https://muse.ai' + p, {
          method: 'POST',
          redirect: 'manual',
          headers: {
            'Content-Type': 'application/json',
            Accept: '*/*',
            Origin: 'https://muse.ai',
            Referer: 'https://muse.ai/',
            'Sec-Fetch-Dest': 'empty',
            'Sec-Fetch-Mode': 'cors',
            'Sec-Fetch-Site': 'same-origin',
            'User-Agent': UA,
            'X-Hatch-Waterfall-Id': waterfallId,
            'X-Hatch-Caa-Reg-Entry-Point': 'LOGIN_HOME',
            ...(jar.size ? { Cookie: jarHeader() } : {}),
            ...extra,
          },
          body: typeof body === 'string' ? body : JSON.stringify(body ?? {}),
        });
        break;
      } catch (e) {
        lastErr = e;
        await new Promise(r => setTimeout(r, 2000));
      }
    }
    if (!res) throw lastErr;
    const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    jarUpdate(setCookies);
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, location: res.headers.get('location'), setCookies, json, text: json ? undefined : text.slice(0, 400) };
  }

  return { jar, waterfallId, call };
}

function extractHatchSess(setCookies, jar) {
  for (const sc of setCookies || []) {
    const m = /^hatch_sess=([^;]+)/.exec(sc);
    if (m && m[1]) return m[1];
  }
  if (jar && jar.has('hatch_sess') && jar.get('hatch_sess')) return jar.get('hatch_sess');
  return null;
}

function saveHatchSess(sess) {
  let list = [];
  if (fs.existsSync(COOKIE_PATH)) {
    try {
      const cj = fs.readFileSync(COOKIE_PATH, 'utf8');
      try { fs.writeFileSync(COOKIE_PATH + '.bak.' + Date.now(), cj, { mode: 0o600 }); } catch {}
      const parsed = JSON.parse(cj);
      if (Array.isArray(parsed)) list = parsed;
    } catch {}
  }
  let found = false;
  for (const c of list) if (c.name === 'hatch_sess') { c.value = sess; found = true; }
  if (!found) list.push({ name: 'hatch_sess', value: sess, domain: '.muse.ai', path: '/' });
  writeSecretJson(COOKIE_PATH, list, 1);
}

/* 公共前半段：restart + send-otp，返回 { client, csrf, sendOtpJson } */
async function beginOtpFlow(email, region, log = () => {}) {
  const client = createAuthHttpClient();

  let r = await client.call('/api/auth/native/restart', {});
  if (r.status !== 201) throw new Error(`restart ${r.status}: ${JSON.stringify(r.json ?? r.text).slice(0, 200)}`);
  const csrf = r.json && r.json.csrf_token;
  const pe = r.json && r.json.password_encryption;
  if (!csrf) throw new Error('restart missing csrf_token');
  log('login: restart ok' + (pe && pe.key_id != null ? ', keyId=' + pe.key_id : ''));

  const sendBody = { contact_point: email, ...(region ? { region } : {}) };
  r = await client.call('/api/auth/native/send-otp', sendBody, { 'X-Hatch-Csrf-Token': csrf });
  if (r.status !== 201 && r.status !== 200) throw new Error(`send-otp ${r.status}: ${JSON.stringify(r.json ?? r.text).slice(0, 200)}`);
  log('login: send-otp ok');

  return { client, csrf, pe, sendOtpJson: r.json || {} };
}

/* 公共落盘 + 返回结果 */
function finalizeSession(sess, json, source, log = () => {}) {
  saveHatchSess(sess);
  log('login: session saved to cookies.json (len=' + sess.length + ')');
  return {
    sess,
    frlAccountId: json && json.auth_meta_session && json.auth_meta_session.frl_account_id,
    redirectTo: json && json.redirect_to,
    source,
  };
}

/* 原有邮箱 + 密码自动登录（保留） */
async function login(opts = {}) {
  const cred = resolveCredentials(opts);
  const log = opts.log || (() => {});
  const { client, csrf, pe } = await beginOtpFlow(cred.email, opts.region, log);
  if (!pe || !pe.public_key || pe.key_id == null) throw new Error('restart missing password_encryption');

  const ts = Math.floor(Date.now() / 1000);
  const blob = await buildBlob(cred.password, pe.public_key, pe.key_id, ts);
  const cp = await client.call('/api/auth/native/confirm-password', { password: blob }, { 'X-Hatch-Csrf-Token': csrf });
  if (cp.status !== 200) throw new Error(`confirm-password ${cp.status}: ${JSON.stringify(cp.json ?? cp.text).slice(0, 200)}`);
  const sess = extractHatchSess(cp.setCookies, client.jar);
  if (!sess) throw new Error('confirm-password ok but no hatch_sess returned');
  return finalizeSession(sess, cp.json, cred.source, log);
}

/* OTP 登录第 1 步：触发发送验证码邮件，保存上下文到 data/otp-state.json */
async function startOtpLogin(opts = {}) {
  const email = resolveOtpEmail(opts);
  const log = opts.log || (() => {});
  const { client, csrf, sendOtpJson } = await beginOtpFlow(email, opts.region, log);
  const state = {
    email,
    csrf,
    waterfallId: client.waterfallId,
    jar: [...client.jar.entries()],
    createdAt: Date.now(),
    step: 'otp_sent',
  };
  writeSecretJson(OTP_STATE_PATH, state, 2);
  return {
    email,
    statePath: OTP_STATE_PATH,
    passwordLoginAvailable: Boolean(sendOtpJson.password_login_available),
    registrationState: sendOtpJson.registration_state || null,
  };
}

function loadOtpState() {
  if (!fs.existsSync(OTP_STATE_PATH)) {
    throw new Error(`缺少 ${OTP_STATE_PATH}，请先运行: node work/login-lib.cjs --otp-start --email <你的邮箱>`);
  }
  const st = JSON.parse(fs.readFileSync(OTP_STATE_PATH, 'utf8'));
  if (!st || !st.csrf || !Array.isArray(st.jar)) throw new Error('otp-state.json 损坏，请重新执行 --otp-start');
  if (st.createdAt && Date.now() - st.createdAt > OTP_STATE_TTL_MS) {
    throw new Error('otp-state.json 已超时（超过 20 分钟），请重新执行 --otp-start');
  }
  return st;
}

/* 统一检查 confirm-otp / select-account 返回体 */
function summarizeResponseError(step, res) {
  const j = res.json || {};
  const msg = j.display_detail || j.detail || j.title || j.type || res.text || ('HTTP ' + res.status);
  return `${step} ${res.status}: ${String(msg).slice(0, 240)}`;
}

/* OTP 登录第 2 步：提交邮件验证码（必要时自动或按指定 account_id 完成 select-account） */
async function finishOtpLogin(opts = {}) {
  const log = opts.log || (() => {});
  const st = loadOtpState();
  const client = createAuthHttpClient(st.jar, st.waterfallId || crypto.randomUUID());
  const rememberDevice = opts.rememberDevice !== false;
  const accountId = opts.accountId || '';

  let finalRes = null;

  if (st.step === 'account_selection_required' && accountId) {
    log('login: resuming select-account');
    finalRes = await client.call(
      '/api/auth/native/select-account',
      { account_id: accountId, remember_device: rememberDevice, security_key_related_origins: false },
      { 'X-Hatch-Csrf-Token': st.csrf }
    );
    if (finalRes.status !== 200) throw new Error(summarizeResponseError('select-account', finalRes));
  } else {
    const code = String(opts.code || process.env.MUSE_OTP || '').trim();
    if (!code) throw new Error('缺少验证码：请传 --code <验证码>、环境变量 MUSE_OTP 或 --code-stdin');

    const res = await client.call(
      '/api/auth/native/confirm-otp',
      { otp_code: code, remember_device: rememberDevice, security_key_related_origins: false },
      { 'X-Hatch-Csrf-Token': st.csrf }
    );
    if (res.status !== 200) throw new Error(summarizeResponseError('confirm-otp', res));
    finalRes = res;

    const j = res.json || {};
    if (j.registration_state === 'account_selection_required') {
      const accounts = Array.isArray(j.accounts) ? j.accounts : [];
      const picked = accountId || (accounts.length === 1 ? accounts[0].account_id : '');
      if (!picked) {
        // 保存已通过 OTP 校验的新 jar 状态，方便下一步直接指定 --account-id
        writeSecretJson(OTP_STATE_PATH, { ...st, csrf: j.csrf_token || st.csrf, jar: [...client.jar.entries()], step: 'account_selection_required' }, 2);
        const listText = accounts.map(a => `${a.account_id} (${(a.profiles || []).map(p => p.display_name || p.platform).join(', ')})`).join('; ');
        throw new Error(`confirm-otp 需要选择账号，请带上 --account-id <id> 重跑 --otp-finish。可选账号: ${listText}`);
      }
      log('login: confirm-otp ok -> select-account');
      finalRes = await client.call(
        '/api/auth/native/select-account',
        { account_id: picked, remember_device: rememberDevice, security_key_related_origins: false },
        { 'X-Hatch-Csrf-Token': j.csrf_token || st.csrf }
      );
      if (finalRes.status !== 200) throw new Error(summarizeResponseError('select-account', finalRes));
    }
  }

  const fj = finalRes.json || {};
  const blockedStates = new Set(['two_factor_required', 'account_selection_required', 'completion_required', 'ntp_upsell']);
  if (fj.registration_state && blockedStates.has(fj.registration_state)) {
    throw new Error(`confirm-otp 未直接完成登录，服务端状态: ${fj.registration_state}`);
  }
  const sess = extractHatchSess(finalRes.setCookies, client.jar);
  if (!sess) throw new Error('confirm-otp ok but no hatch_sess returned');

  try { fs.rmSync(OTP_STATE_PATH); } catch {}
  return finalizeSession(sess, fj, 'otp', log);
}

function parseCliArgs(argv) {
  const a = { mode: 'password', email: '', code: '', codeStdin: false, accountId: '', region: '' };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === '--otp-start') a.mode = 'otp-start';
    else if (v === '--otp-finish') a.mode = 'otp-finish';
    else if (v === '--email') a.email = argv[++i] || '';
    else if (v === '--code') a.code = argv[++i] || '';
    else if (v === '--code-stdin') a.codeStdin = true;
    else if (v === '--account-id') a.accountId = argv[++i] || '';
    else if (v === '--region') a.region = argv[++i] || '';
  }
  return a;
}

module.exports = {
  login,
  startOtpLogin,
  finishOtpLogin,
  buildBlob,
  resolveCredentials,
  resolveOtpEmail,
};

if (require.main === module) {
  (async () => {
    const a = parseCliArgs(process.argv.slice(2));
    if (a.mode === 'otp-start') {
      const r = await startOtpLogin({ email: a.email, region: a.region, log: console.log });
      console.log(`OTP SENT. email=${r.email} state=${r.statePath} password_login_available=${r.passwordLoginAvailable}`);
      return;
    }
    if (a.mode === 'otp-finish') {
      let code = a.code || process.env.MUSE_OTP || '';
      if (a.codeStdin && !code) code = fs.readFileSync(0, 'utf8').trim();
      const r = await finishOtpLogin({ code, accountId: a.accountId, log: console.log });
      console.log('OTP LOGIN OK. source=' + r.source + ' frl_account_id =', r.frlAccountId, 'redirect_to =', r.redirectTo);
      return;
    }
    const r = await login({ email: a.email || undefined, region: a.region || undefined, log: console.log });
    console.log('LOGIN OK. source=' + r.source + ' frl_account_id =', r.frlAccountId, 'redirect_to =', r.redirectTo);
  })().catch(e => {
    if (e.code === 'NO_CREDENTIALS' || e.code === 'NO_EMAIL') { console.error('\n' + e.message + '\n'); process.exit(2); }
    console.error('LOGIN FAIL:', e.message);
    process.exit(1);
  });
}
