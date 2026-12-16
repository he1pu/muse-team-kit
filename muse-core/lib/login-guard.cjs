'use strict';
/*
 * 自动登录熔断保护（防循环发 OTP 邮件触发风控）
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { resolvePaths, ensureDir, writeSecretJson } = require('./paths.cjs');

const BLOCK_EXIT = 75;
const BLOCK_RE = /\b429\b|too many|tooManyAttempts|rate.?limit|try again|again later|throttl|captcha|verif|otp required|code required|2fa|two_factor|稍后|过几分钟|频繁|验证码/i;

function envNonNegInt(name, dflt) {
  const raw = process.env[name];
  if (raw == null || raw === '') return dflt;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
}

function envPositiveFloat(name, dflt) {
  const raw = process.env[name];
  if (raw == null || raw === '') return dflt;
  const n = parseFloat(raw);
  return Number.isFinite(n) && n > 0 ? n : dflt;
}

function isBlockingError(e) {
  const s = String((e && e.message) || e) + ' ' + String((e && e.code) || '');
  if (e && e.code === 'NO_CREDENTIALS') return false;
  if (BLOCK_RE.test(s)) return true;
  return /send-otp (failed|[45]\d\d)|loginCodeSend|confirm-password (failed|[45]\d\d)|confirm-otp (failed|[45]\d\d)|select-account (failed|[45]\d\d)|no hatch_sess/i.test(s);
}

function isVmAuthNoMatch(e) {
  return /hatch_vm_auth_no_match|Gateway VM auth token unavailable/i.test(String((e && e.message) || e));
}

function createLoginGuard(opts = {}) {
  const p = resolvePaths({ dataDir: opts.dataDir || process.env.MUSE_GUARD_DATA });
  const markerPath = p.LOGIN_BLOCKED_PATH;
  const attemptsPath = p.LOGIN_ATTEMPTS_PATH;
  const maxAttempts = opts.maxAttempts ?? envNonNegInt('MUSE_GUARD_MAX', 2);
  const windowMs = (opts.windowHours ?? envPositiveFloat('MUSE_GUARD_WINDOW_H', 6)) * 3600 * 1000;
  const notifyBin = opts.notifyBin ?? (process.env.MUSE_GUARD_NOTIFY || '');
  const clearHint = `rm -f "${markerPath}" "${attemptsPath}"`;

  const isBlocked = () => fs.existsSync(markerPath);
  const readMarker = () => {
    try { return JSON.parse(fs.readFileSync(markerPath, 'utf8')); } catch { return null; }
  };

  function loadAttempts() {
    try {
      const a = JSON.parse(fs.readFileSync(attemptsPath, 'utf8'));
      return Array.isArray(a) ? a.filter(n => Number.isFinite(n)) : [];
    } catch {
      return [];
    }
  }

  function recentAttempts(now = Date.now()) {
    return loadAttempts().filter(t => now - t < windowMs);
  }

  function recordAttempt(now = Date.now()) {
    ensureDir(path.dirname(attemptsPath));
    const a = recentAttempts(now);
    a.push(now);
    writeSecretJson(attemptsPath, a, 0);
    return now;
  }

  function forgetAttempt(ts) {
    const a = loadAttempts();
    const i = a.lastIndexOf(ts);
    if (i >= 0) a.splice(i, 1);
    if (a.length === 0) {
      try { fs.rmSync(attemptsPath); } catch {}
      return;
    }
    writeSecretJson(attemptsPath, a, 0);
  }

  function tripBlock(reason, detail, log = console.error) {
    if (!isBlocked()) {
      ensureDir(path.dirname(markerPath));
      const m = {
        reason,
        detail: String(detail || '').slice(0, 300),
        at: new Date().toISOString(),
        attempts_in_window: recentAttempts().length,
        host: os.hostname(),
        notified: false,
        clear: clearHint,
      };
      writeSecretJson(markerPath, m, 2);
      log({
        event: 'LOGIN_BLOCKED',
        level: 'CRITICAL',
        reason,
        detail: m.detail,
        marker: markerPath,
        msg: 'muse 自动登录已熔断（验证码/限流/VM 鉴权），不再请求验证码。人工处理后执行: ' + clearHint,
      });
      if (notifyBin) {
        try {
          const r = require('child_process').spawnSync(
            notifyBin,
            [`[${m.host}] Muse 自动登录已熔断（${reason}），不会再发验证码。人工处理后执行 ${clearHint}`],
            { timeout: 30000 }
          );
          m.notified = r.status === 0;
          writeSecretJson(markerPath, m, 2);
        } catch (e) {
          log({ event: 'LOGIN_BLOCKED_notify_error', error: e.message });
        }
      }
    }
    const err = new Error('LOGIN_BLOCKED: ' + reason);
    err.code = 'LOGIN_BLOCKED';
    return err;
  }

  async function guardedLogin(loginFn, loginOpts, log) {
    if (isBlocked()) throw Object.assign(new Error('LOGIN_BLOCKED marker present'), { code: 'LOGIN_BLOCKED' });
    if (recentAttempts().length >= maxAttempts) {
      throw tripBlock('attempt_cap', `>= ${maxAttempts} auto-logins within window`, log);
    }
    const ts = recordAttempt();
    try {
      return await loginFn(loginOpts);
    } catch (e) {
      if (e && e.code === 'NO_CREDENTIALS') {
        try { forgetAttempt(ts); } catch {}
        throw e;
      }
      if (isBlockingError(e)) throw tripBlock('login_refused', e.message, log);
      throw e;
    }
  }

  return {
    BLOCK_EXIT,
    MARKER: markerPath,
    ATTEMPTS: attemptsPath,
    MAX_ATTEMPTS: maxAttempts,
    CLEAR_HINT: clearHint,
    isBlocked,
    readMarker,
    recentAttempts,
    tripBlock,
    guardedLogin,
    isBlockingError,
    isVmAuthNoMatch,
  };
}

module.exports = {
  createLoginGuard,
  BLOCK_EXIT,
  isBlockingError,
  isVmAuthNoMatch,
};
