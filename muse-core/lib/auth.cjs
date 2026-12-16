'use strict';
/*
 * muse.ai 登录与会话模块：支持「邮箱 + 密码」与「纯邮箱 OTP 验证码」
 *
 * 命令行用法：
 *   node muse-core/lib/auth.cjs --otp-start --email you@example.com [--data-dir <dir>]
 *   printf '%s' '123456' | node muse-core/lib/auth.cjs --otp-finish --code-stdin [--account-id <id>] [--data-dir <dir>]
 *   node muse-core/lib/auth.cjs --status [--data-dir <dir>]
 *   node muse-core/lib/auth.cjs [--email <addr>] [--data-dir <dir>]   # 邮箱 + 密码登录
 */
const fs = require('fs');
const crypto = require('crypto');
const { webcrypto, randomBytes } = crypto;
const { fetchWithProxy, normalizeProxyUrl, UA } = require('./proxy.cjs');
const { resolvePaths, writeSecretJson } = require('./paths.cjs');

let sodi = null;
try { sodi = require('sodium-native'); } catch {}

const OTP_STATE_TTL_MS = 20 * 60 * 1000;

function readCredentialFile(credPath) {
  if (!fs.existsSync(credPath)) return { found: false, email: '', password: '' };
  try {
    const j = JSON.parse(fs.readFileSync(credPath, 'utf8'));
    return { found: true, email: j.email || j.username || '', password: j.password || '' };
  } catch {
    return { found: false, email: '', password: '' };
  }
}

function resolveCredentials(opts = {}) {
  const paths = resolvePaths(opts);
  const envE = process.env.MUSE_USER || process.env.MUSE_EMAIL || '';
  const envP = process.env.MUSE_PASSWORD || '';
  const fileCred = readCredentialFile(paths.CRED_PATH);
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
      '  [A] 设置环境变量:  MUSE_USER=你的邮箱   MUSE_PASSWORD=你的密码\n' +
      '  [B] 创建凭据文件:  ' + paths.CRED_PATH + '  ({"email":"...","password":"..."})\n' +
      '  [C] 邮箱 OTP 登录: node muse-core/lib/auth.cjs --otp-start --email 你的邮箱\n' +
      (fileCred.found ? '  ⚠ 检测到 credentials.json 但 email/password 不完整\n' : '') +
      (envE || envP ? '  ⚠ 检测到环境变量但 MUSE_USER / MUSE_PASSWORD 不完整\n' : '')
    );
    e.code = 'NO_CREDENTIALS';
    throw e;
  }
  return { email, password, source };
}

function resolveOtpEmail(opts = {}) {
  const paths = resolvePaths(opts);
  const envE = process.env.MUSE_USER || process.env.MUSE_EMAIL || '';
  const fileCred = readCredentialFile(paths.CRED_PATH);
  const email = String(opts.email || envE || fileCred.email || '').trim();
  if (!email) {
    const e = new Error('缺少邮箱地址：请传 --email <你的邮箱>，或设置环境变量 MUSE_USER / MUSE_EMAIL');
    e.code = 'NO_EMAIL';
    throw e;
  }
  return email;
}

function sessionStatus(opts = {}) {
  const paths = resolvePaths(opts);
  const out = { cookiePath: paths.COOKIE_PATH, cookieFile: false, session: false, expiresInDays: null, expired: null };
  let list;
  try {
    list = JSON.parse(fs.readFileSync(paths.COOKIE_PATH, 'utf8'));
  } catch {
    return out;
  }
  out.cookieFile = true;
  const c = Array.isArray(list) ? list.find(x => x && x.name === 'hatch_sess') : null;
  if (c && typeof c.value === 'string' && c.value.length > 10) {
    out.session = true;
    try {
      const b64 = String(c.value).split('.')[0].replace(/-/g, '+').replace(/_/g, '/');
      const payload = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
      if (payload && payload.exp) {
        const secs = payload.exp - Math.floor(Date.now() / 1000);
        out.expiresInDays = Math.round(secs / 8640) / 10;
        out.expired = secs <= 0;
      }
    } catch {}
  }
  return out;
}

function daysText(st) {
  return st.expiresInDays != null
    ? `hatch_sess 约剩 ${st.expiresInDays} 天`
    : 'hatch_sess 有效（过期时间未能从 token 解析，按 30 天计）';
}

async function buildBlob(password, pk, keyId, ts) {
  if (!sodi) throw new Error('sodium-native 未安装（请在 muse-core/ 运行 npm install），无法构造密码信封');
  const t = String(pk).trim();
  const pkBytes = Buffer.from(t, /^[0-9a-fA-F]{64}$/.test(t) ? 'hex' : 'base64');
  if (pkBytes.length !== 32) throw new Error('bad server pubkey len ' + pkBytes.length);
  const aesKey = randomBytes(32);
  const seal = Buffer.alloc(32 + sodi.crypto_box_SEALBYTES);
  sodi.crypto_box_seal(seal, aesKey, pkBytes);
  const key = await webcrypto.subtle.importKey('raw', aesKey, 'AES-GCM', false, ['encrypt']);
  const ct = Buffer.from(await webcrypto.subtle.encrypt(
    { name: 'AES-GCM', iv: new Uint8Array(12), additionalData: Buffer.from(String(ts), 'utf8'), tagLength: 128 },
    key,
    Buffer.from(password, 'utf8')
  ));
  const tag = ct.subarray(ct.length - 16);
  const body = ct.subarray(0, ct.length - 16);
  const h = Buffer.alloc(4 + seal.length + 16 + body.length);
  h[0] = 1;
  h[1] = keyId & 0xff;
  h[2] = seal.length & 0xff;
  h[3] = (seal.length >> 8) & 0xff;
  seal.copy(h, 4);
  tag.copy(h, 4 + seal.length);
  body.copy(h, 4 + seal.length + 16);
  return `#PWD_BROWSER:5:${ts}:${Buffer.from(h).toString('base64')}`;
}

function createAuthHttpClient(initialJarEntries = [], waterfallId = crypto.randomUUID(), opts = {}) {
  const jar = new Map(initialJarEntries);
  const jarHeader = () => [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  const jarUpdate = (sets) => {
    for (const sc of sets) {
      const m = /^([^=]+)=([^;]*)/.exec(sc);
      if (!m) continue;
      const n = m[1].trim();
      const v = m[2];
      if (/expires=Thu, 01 Jan 1970/i.test(sc)) jar.delete(n);
      else jar.set(n, v);
    }
  };

  async function call(p, body, extra = {}) {
    let res;
    let lastErr;
    for (let i = 1; i <= 6; i++) {
      try {
        res = await fetchWithProxy('https://muse.ai' + p, {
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

function saveHatchSess(sess, opts = {}) {
  const paths = resolvePaths(opts);
  let list = [];
  if (fs.existsSync(paths.COOKIE_PATH)) {
    try {
      const cj = fs.readFileSync(paths.COOKIE_PATH, 'utf8');
      try { fs.writeFileSync(paths.COOKIE_PATH + '.bak.' + Date.now(), cj, { mode: 0o600 }); } catch {}
      const parsed = JSON.parse(cj);
      if (Array.isArray(parsed)) list = parsed;
    } catch {}
  }
  let found = false;
  for (const c of list) {
    if (c.name === 'hatch_sess') {
      c.value = sess;
      found = true;
    }
  }
  if (!found) list.push({ name: 'hatch_sess', value: sess, domain: '.muse.ai', path: '/' });
  writeSecretJson(paths.COOKIE_PATH, list, 1);
  return paths.COOKIE_PATH;
}

async function beginOtpFlow(email, region, log = () => {}, opts = {}) {
  const client = createAuthHttpClient([], crypto.randomUUID(), opts);

  let r = await client.call('/api/auth/native/restart', {});
  if (r.status !== 201) throw new Error(`restart ${r.status}: ${JSON.stringify(r.json ?? r.text).slice(0, 200)}`);
  const csrf = r.json && r.json.csrf_token;
  const pe = r.json && r.json.password_encryption;
  const tosContentVersion = (r.json && r.json.tos && r.json.tos.content_version) || null;
  if (!csrf) throw new Error('restart missing csrf_token');
  log('login: restart ok' + (pe && pe.key_id != null ? ', keyId=' + pe.key_id : ''));

  const sendBody = { contact_point: email, ...(region ? { region } : {}) };
  r = await client.call('/api/auth/native/send-otp', sendBody, { 'X-Hatch-Csrf-Token': csrf });
  if (r.status !== 201 && r.status !== 200) {
    throw new Error(`send-otp ${r.status}: ${JSON.stringify(r.json ?? r.text).slice(0, 200)}`);
  }
  log('login: send-otp ok');
  return { client, csrf, pe, tosContentVersion, sendOtpJson: r.json || {} };
}

function finalizeSession(sess, json, source, opts = {}) {
  const log = opts.log || (() => {});
  const cookiePath = saveHatchSess(sess, opts);
  log('login: session saved to ' + cookiePath + ' (len=' + sess.length + ')');
  return {
    sess,
    cookiePath,
    frlAccountId: json && json.auth_meta_session && json.auth_meta_session.frl_account_id,
    redirectTo: json && json.redirect_to,
    source,
  };
}

async function login(opts = {}) {
  const cred = resolveCredentials(opts);
  const log = opts.log || (() => {});
  const { client, csrf, pe } = await beginOtpFlow(cred.email, opts.region, log, opts);
  if (!pe || !pe.public_key || pe.key_id == null) throw new Error('restart missing password_encryption');

  const ts = Math.floor(Date.now() / 1000);
  const blob = await buildBlob(cred.password, pe.public_key, pe.key_id, ts);
  const cp = await client.call('/api/auth/native/confirm-password', { password: blob }, { 'X-Hatch-Csrf-Token': csrf });
  if (cp.status !== 200) throw new Error(`confirm-password ${cp.status}: ${JSON.stringify(cp.json ?? cp.text).slice(0, 200)}`);
  const sess = extractHatchSess(cp.setCookies, client.jar);
  if (!sess) throw new Error('confirm-password ok but no hatch_sess returned');
  return finalizeSession(sess, cp.json, cred.source, opts);
}

function normalizeBirthday(raw) {
  const s = String(raw || '').trim();
  const m = /^(\d{4})[-./](\d{1,2})[-./](\d{1,2})$/.exec(s);
  if (!m) throw new Error(`无效生日格式 "${raw}"，请使用 YYYY-MM-DD（也兼容 YYYY.M.D，如 1996.6.19）`);
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    throw new Error(`无效日历日期: "${raw}"`);
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function resolveRegistrationName(opts = {}) {
  let firstName = String(opts.firstName || '').trim();
  let lastName = String(opts.lastName || '').trim();
  if ((!firstName || !lastName) && opts.name) {
    const parts = String(opts.name).trim().split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      firstName = firstName || parts[0];
      lastName = lastName || parts.slice(1).join(' ');
    }
  }
  return { firstName, lastName };
}

async function startOtpLogin(opts = {}) {
  const paths = resolvePaths(opts);
  const email = resolveOtpEmail(opts);
  const log = opts.log || (() => {});
  const { client, csrf, pe, tosContentVersion, sendOtpJson } = await beginOtpFlow(email, opts.region, log, opts);
  const state = {
    email,
    csrf,
    pe: pe || null,
    tosContentVersion,
    waterfallId: client.waterfallId,
    jar: [...client.jar.entries()],
    createdAt: Date.now(),
    step: 'otp_sent',
    flow: sendOtpJson.flow || null,
    hasMuseAccount: sendOtpJson.has_muse_account ?? null,
  };
  writeSecretJson(paths.OTP_STATE_PATH, state, 2);
  return {
    email,
    statePath: paths.OTP_STATE_PATH,
    flow: state.flow,
    hasMuseAccount: state.hasMuseAccount,
    passwordLoginAvailable: Boolean(sendOtpJson.password_login_available),
    registrationState: sendOtpJson.registration_state || null,
  };
}

function loadOtpState(opts = {}) {
  const paths = resolvePaths(opts);
  if (!fs.existsSync(paths.OTP_STATE_PATH)) {
    throw new Error(`缺少 ${paths.OTP_STATE_PATH}，请先运行: node muse-core/lib/auth.cjs --otp-start --email <你的邮箱>`);
  }
  const st = JSON.parse(fs.readFileSync(paths.OTP_STATE_PATH, 'utf8'));
  if (!st || !st.csrf || !Array.isArray(st.jar)) throw new Error('otp-state.json 损坏，请重新执行 --otp-start');
  if (st.createdAt && Date.now() - st.createdAt > OTP_STATE_TTL_MS) {
    throw new Error('otp-state.json 已超时（超过 20 分钟），请重新执行 --otp-start');
  }
  return { st, otpStatePath: paths.OTP_STATE_PATH };
}

function summarizeResponseError(step, res) {
  const j = res.json || {};
  const typeTag = j.type ? ` [${j.type}]` : '';
  const msg = j.display_detail || j.detail || j.title || j.type || res.text || ('HTTP ' + res.status);
  return `${step} ${res.status}${typeTag}: ${String(msg).slice(0, 240)}`;
}

async function submitRegisterCompletion(client, csrf, st, opts = {}) {
  const log = opts.log || (() => {});
  const dateOfBirth = normalizeBirthday(opts.birthday);
  const requiresName = st.requiresName !== false;
  const { firstName, lastName } = resolveRegistrationName(opts);
  if (requiresName && (!firstName || !lastName)) {
    throw new Error('新账号注册需要提供姓名（传 --name "First Last" 或 --first-name 和 --last-name）');
  }
  const body = {
    date_of_birth: dateOfBirth,
    remember_device: opts.rememberDevice !== false,
  };
  if (firstName && lastName) {
    body.first_name = firstName;
    body.last_name = lastName;
  }
  const tosVer = opts.tosContentVersion || st.tosContentVersion;
  if (tosVer) body.tos_content_version = tosVer;
  if (opts.password && st.pe && st.pe.public_key && st.pe.key_id != null) {
    body.password = await buildBlob(opts.password, st.pe.public_key, st.pe.key_id, Math.floor(Date.now() / 1000));
  }
  log('login: submitting register-completion');
  const res = await client.call('/api/auth/native/register-completion', body, { 'X-Hatch-Csrf-Token': csrf });
  if (res.status !== 200 && res.status !== 201 && res.status !== 302 && res.status !== 303) {
    throw new Error(summarizeResponseError('register-completion', res));
  }
  return res;
}

async function finishOtpLogin(opts = {}) {
  const log = opts.log || (() => {});
  const { st, otpStatePath } = loadOtpState(opts);
  const client = createAuthHttpClient(st.jar, st.waterfallId || crypto.randomUUID(), opts);
  const rememberDevice = opts.rememberDevice !== false;
  const accountId = opts.accountId || '';

  let finalRes = null;

  if (st.step === 'completion_required') {
    finalRes = await submitRegisterCompletion(client, st.csrf, st, opts);
  } else if (st.step === 'account_selection_required' && accountId) {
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
        writeSecretJson(otpStatePath, {
          ...st,
          csrf: j.csrf_token || st.csrf,
          jar: [...client.jar.entries()],
          step: 'account_selection_required',
        }, 2);
        const listText = accounts
          .map(a => `${a.account_id} (${(a.profiles || []).map(p => p.display_name || p.platform).join(', ')})`)
          .join('; ');
        throw new Error(`confirm-otp 需要选择账号，请带上 --account-id <id> 重跑 --otp-finish。可选账号: ${listText}`);
      }
      log('login: confirm-otp ok -> select-account');
      finalRes = await client.call(
        '/api/auth/native/select-account',
        { account_id: picked, remember_device: rememberDevice, security_key_related_origins: false },
        { 'X-Hatch-Csrf-Token': j.csrf_token || st.csrf }
      );
      if (finalRes.status !== 200) throw new Error(summarizeResponseError('select-account', finalRes));
    } else if (j.registration_state === 'completion_required') {
      const nextCsrf = j.csrf_token || st.csrf;
      const nextState = {
        ...st,
        csrf: nextCsrf,
        jar: [...client.jar.entries()],
        step: 'completion_required',
        requiresName: Boolean(j.requires_name),
        tosContentVersion: (j.tos && j.tos.content_version) || st.tosContentVersion || null,
      };
      writeSecretJson(otpStatePath, nextState, 2);

      const { firstName, lastName } = resolveRegistrationName(opts);
      const hasProfile = Boolean(opts.birthday) && (!nextState.requiresName || (firstName && lastName));
      if (!hasProfile) {
        return {
          status: 'completion_required',
          email: st.email,
          requiresName: nextState.requiresName,
          maskedContact: j.masked_contact || null,
          statePath: otpStatePath,
          nextStep: '请运行 register-complete 并传入 --name "First Last" 与 --birthday YYYY-MM-DD 完成注册',
        };
      }
      log('login: confirm-otp ok -> register-completion');
      finalRes = await submitRegisterCompletion(client, nextCsrf, nextState, opts);
    }
  }

  const fj = finalRes.json || {};
  const blockedStates = new Set(['two_factor_required', 'account_selection_required', 'completion_required', 'ntp_upsell']);
  if (fj.registration_state && blockedStates.has(fj.registration_state)) {
    throw new Error(`认证未直接完成，服务端状态: ${fj.registration_state}`);
  }
  const sess = extractHatchSess(finalRes.setCookies, client.jar);
  if (!sess) throw new Error('认证返回 200 但未收到 hatch_sess');

  try { fs.rmSync(otpStatePath); } catch {}
  return {
    status: 'authenticated',
    ...finalizeSession(sess, fj, st.step === 'completion_required' || opts.birthday ? 'register' : 'otp', opts),
  };
}

async function completeRegistration(opts = {}) {
  return await finishOtpLogin(opts);
}

function parseCliArgs(argv) {
  const a = {
    mode: 'password',
    email: '',
    code: '',
    codeStdin: false,
    accountId: '',
    region: '',
    dataDir: '',
    proxy: '',
    noProxy: false,
    name: '',
    firstName: '',
    lastName: '',
    birthday: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === '--otp-start') a.mode = 'otp-start';
    else if (v === '--otp-finish') a.mode = 'otp-finish';
    else if (v === '--register-complete') a.mode = 'register-complete';
    else if (v === '--status') a.mode = 'status';
    else if (v === '--email') a.email = argv[++i] || '';
    else if (v === '--code') a.code = argv[++i] || '';
    else if (v === '--code-stdin') a.codeStdin = true;
    else if (v === '--account-id') a.accountId = argv[++i] || '';
    else if (v === '--region') a.region = argv[++i] || '';
    else if (v === '--data-dir') a.dataDir = argv[++i] || '';
    else if (v === '--no-proxy') a.noProxy = true;
    else if (v === '--proxy') {
      const val = argv[++i];
      if (!val || val.startsWith('--')) throw new Error('--proxy 需要指定代理地址（如 http://127.0.0.1:7890）');
      a.proxy = normalizeProxyUrl(val);
    } else if (v.startsWith('--proxy=')) {
      a.proxy = normalizeProxyUrl(v.slice('--proxy='.length));
    }
    else if (v === '--name') a.name = argv[++i] || '';
    else if (v === '--first-name') a.firstName = argv[++i] || '';
    else if (v === '--last-name') a.lastName = argv[++i] || '';
    else if (v === '--birthday') a.birthday = argv[++i] || '';
  }
  return a;
}

module.exports = {
  login,
  startOtpLogin,
  finishOtpLogin,
  completeRegistration,
  normalizeBirthday,
  resolveRegistrationName,
  saveHatchSess,
  buildBlob,
  resolveCredentials,
  resolveOtpEmail,
  sessionStatus,
  daysText,
};

if (require.main === module) {
  (async () => {
    const a = parseCliArgs(process.argv.slice(2));
    const dirOpts = {};
    if (a.dataDir) dirOpts.dataDir = a.dataDir;
    if (a.noProxy) dirOpts.noProxy = true;
    else if (a.proxy) dirOpts.proxy = a.proxy;
    if (a.mode === 'status') {
      const st = sessionStatus(dirOpts);
      console.log(JSON.stringify({ ...st, summary: st.session && !st.expired ? daysText(st) : 'no active session' }, null, 2));
      return;
    }
    if (a.mode === 'otp-start') {
      const r = await startOtpLogin({ ...dirOpts, email: a.email, region: a.region, log: console.log });
      console.log(`OTP SENT. email=${r.email} flow=${r.flow} state=${r.statePath} password_login_available=${r.passwordLoginAvailable}`);
      return;
    }
    if (a.mode === 'otp-finish' || a.mode === 'register-complete') {
      let code = a.code || process.env.MUSE_OTP || '';
      if (a.codeStdin && !code) code = fs.readFileSync(0, 'utf8').trim();
      const r = await finishOtpLogin({
        ...dirOpts,
        code,
        accountId: a.accountId,
        name: a.name,
        firstName: a.firstName,
        lastName: a.lastName,
        birthday: a.birthday,
        log: console.log,
      });
      if (r.status === 'completion_required') {
        console.log(JSON.stringify(r, null, 2));
        return;
      }
      console.log('AUTH OK. source=' + r.source + ' frl_account_id =', r.frlAccountId, 'redirect_to =', r.redirectTo);
      return;
    }
    const r = await login({ ...dirOpts, email: a.email || undefined, region: a.region || undefined, log: console.log });
    console.log('LOGIN OK. source=' + r.source + ' frl_account_id =', r.frlAccountId, 'redirect_to =', r.redirectTo);
  })().catch(e => {
    if (e.code === 'NO_CREDENTIALS' || e.code === 'NO_EMAIL') {
      console.error('\n' + e.message + '\n');
      process.exit(2);
    }
    console.error('LOGIN FAIL:', e.message);
    process.exit(1);
  });
}
