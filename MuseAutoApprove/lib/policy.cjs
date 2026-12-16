'use strict';
/*
 * 运行时审批策略管理与热加载（data/policy.json）
 *
 * CLI 用法:
 *   node MuseAutoApprove/lib/policy.cjs show [--data-dir <dir>]
 *   node MuseAutoApprove/lib/policy.cjs set [--decision allow_once|allow_session|allow_always]
 *                                           [--scope destination_domain|entity]
 *                                           [--delay <ms>]
 *                                           [--fallback-once|--no-fallback]
 *                                           [--dry|--no-dry] [--paused|--resume]
 *                                           [--data-dir <dir>]
 *   node MuseAutoApprove/lib/policy.cjs clear [--data-dir <dir>]
 */
const fs = require('fs');
const { resolvePaths, writeSecretJson } = require('../../muse-core/lib/paths.cjs');

const ALLOWED_DECISIONS = new Set(['allow_once', 'allow_session', 'allow_always']);
const ALLOWED_SCOPES = new Set(['destination_domain', 'entity']);
const ALLOWED_KEYS = new Set(['decision', 'scope', 'fallbackOnce', 'dry', 'paused', 'delayMs', 'updatedAt']);
const MAX_DELAY_MS = 60000;

const DEFAULT_POLICY = {
  decision: 'allow_always',
  scope: 'destination_domain',
  fallbackOnce: true,
  dry: false,
  paused: false,
  delayMs: 1000,
};

function isValidDelayMs(v) {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= MAX_DELAY_MS;
}

function normalizeBase(baseOpts = {}) {
  return {
    decision: baseOpts.decision || DEFAULT_POLICY.decision,
    scope: baseOpts.scope || DEFAULT_POLICY.scope,
    fallbackOnce: baseOpts.fallbackOnce !== undefined ? Boolean(baseOpts.fallbackOnce) : DEFAULT_POLICY.fallbackOnce,
    dry: Boolean(baseOpts.dry),
    paused: Boolean(baseOpts.paused),
    delayMs: isValidDelayMs(baseOpts.delayMs) ? baseOpts.delayMs : DEFAULT_POLICY.delayMs,
  };
}

function validatePolicy(raw, baseOpts = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('policy.json 必须是 JSON 对象');
  }
  for (const k of Object.keys(raw)) {
    if (!ALLOWED_KEYS.has(k)) throw new Error(`不允许的策略字段: ${k}`);
  }
  const out = normalizeBase(baseOpts);

  if (raw.decision !== undefined) {
    if (typeof raw.decision !== 'string' || !ALLOWED_DECISIONS.has(raw.decision)) {
      throw new Error(`非法 decision "${raw.decision}"（热切换仅支持: ${[...ALLOWED_DECISIONS].join(', ')}）`);
    }
    out.decision = raw.decision;
  }
  if (raw.scope !== undefined) {
    if (typeof raw.scope !== 'string' || !ALLOWED_SCOPES.has(raw.scope)) {
      throw new Error(`非法 scope "${raw.scope}"（仅支持: ${[...ALLOWED_SCOPES].join(', ')}）`);
    }
    out.scope = raw.scope;
  }
  for (const bk of ['fallbackOnce', 'dry', 'paused']) {
    if (raw[bk] !== undefined) {
      if (typeof raw[bk] !== 'boolean') throw new Error(`字段 ${bk} 必须是 boolean`);
      out[bk] = raw[bk];
    }
  }
  if (raw.delayMs !== undefined) {
    if (!isValidDelayMs(raw.delayMs)) {
      throw new Error(`字段 delayMs 必须是 0~${MAX_DELAY_MS} 的整数（毫秒）`);
    }
    out.delayMs = raw.delayMs;
  }
  return out;
}

function policyEquals(a, b) {
  return a.decision === b.decision &&
    a.scope === b.scope &&
    Boolean(a.fallbackOnce) === Boolean(b.fallbackOnce) &&
    Boolean(a.dry) === Boolean(b.dry) &&
    Boolean(a.paused) === Boolean(b.paused) &&
    Number(a.delayMs) === Number(b.delayMs);
}

class PolicyWatcher {
  constructor(baseOpts = {}, policyPath = resolvePaths().POLICY_PATH) {
    this.baseOpts = normalizeBase(baseOpts);
    this.policyPath = policyPath;
    this.active = { ...this.baseOpts };
    this.activeSource = 'cli';
    this.lastMtimeMs = null;
    this.lastRaw = null;
    this.lastErrorKey = null;
  }

  reloadIfNeeded() {
    let st = null;
    try {
      st = fs.statSync(this.policyPath);
    } catch (e) {
      if (e && e.code === 'ENOENT') {
        this.lastMtimeMs = null;
        this.lastRaw = null;
        this.lastErrorKey = null;
        if (this.activeSource === 'file') {
          this.activeSource = 'cli';
          if (!policyEquals(this.active, this.baseOpts)) {
            this.active = { ...this.baseOpts };
            return { changed: true, policy: { ...this.active }, source: 'cli' };
          }
        }
        return { changed: false, policy: { ...this.active }, source: this.activeSource };
      }
      return { changed: false, policy: { ...this.active }, source: this.activeSource, error: e.message };
    }

    let rawText;
    try {
      rawText = fs.readFileSync(this.policyPath, 'utf8');
    } catch (e) {
      return { changed: false, policy: { ...this.active }, source: this.activeSource, error: e.message };
    }

    if (this.lastMtimeMs === st.mtimeMs && this.lastRaw === rawText) {
      return { changed: false, policy: { ...this.active }, source: this.activeSource };
    }

    try {
      const next = validatePolicy(JSON.parse(rawText), this.baseOpts);
      this.lastMtimeMs = st.mtimeMs;
      this.lastRaw = rawText;
      this.lastErrorKey = null;

      const changed = !policyEquals(this.active, next) || this.activeSource !== 'file';
      this.active = next;
      this.activeSource = 'file';
      return { changed, policy: { ...this.active }, source: 'file' };
    } catch (e) {
      this.lastMtimeMs = st.mtimeMs;
      this.lastRaw = rawText;
      const errKey = `${st.mtimeMs}:${e.message}`;
      const isNewErr = this.lastErrorKey !== errKey;
      this.lastErrorKey = errKey;
      return {
        changed: false,
        policy: { ...this.active },
        source: this.activeSource,
        error: isNewErr ? e.message : undefined,
      };
    }
  }
}

function readPolicyFile(policyPath = resolvePaths().POLICY_PATH) {
  if (!fs.existsSync(policyPath)) return null;
  return validatePolicy(JSON.parse(fs.readFileSync(policyPath, 'utf8')), DEFAULT_POLICY);
}

function writePolicyPatch(patch, policyPath = resolvePaths().POLICY_PATH) {
  let current = { ...DEFAULT_POLICY };
  if (fs.existsSync(policyPath)) {
    try { current = readPolicyFile(policyPath) || current; } catch {}
  }
  const merged = validatePolicy({ ...current, ...patch }, DEFAULT_POLICY);
  const payload = { ...merged, updatedAt: new Date().toISOString() };
  writeSecretJson(policyPath, payload, 2);
  return payload;
}

function parseSetArgs(argv) {
  const patch = {};
  let dataDir = '';
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === '--decision') patch.decision = argv[++i];
    else if (v === '--always') patch.decision = 'allow_always';
    else if (v === '--once') patch.decision = 'allow_once';
    else if (v === '--scope') patch.scope = argv[++i];
    else if (v === '--fallback-once') patch.fallbackOnce = true;
    else if (v === '--no-fallback') patch.fallbackOnce = false;
    else if (v === '--dry') patch.dry = true;
    else if (v === '--no-dry') patch.dry = false;
    else if (v === '--paused' || v === '--pause') patch.paused = true;
    else if (v === '--resume' || v === '--no-paused') patch.paused = false;
    else if (v === '--delay') {
      const raw = argv[++i];
      if (raw === undefined || !/^\d+$/.test(raw)) {
        throw new Error(`--delay 需要 0~${MAX_DELAY_MS} 的非负整数（毫秒）`);
      }
      patch.delayMs = parseInt(raw, 10);
    }
    else if (v === '--data-dir') dataDir = argv[++i] || '';
    else throw new Error(`未知参数: ${v}`);
  }
  if (Object.keys(patch).length === 0) {
    throw new Error('请至少指定一个要修改的策略参数（如 --decision allow_once / --always / --paused / --resume）');
  }
  return { patch, dataDir };
}

function extractDataDir(argv) {
  const idx = argv.indexOf('--data-dir');
  return idx >= 0 ? (argv[idx + 1] || '') : '';
}

module.exports = {
  ALLOWED_DECISIONS,
  ALLOWED_SCOPES,
  MAX_DELAY_MS,
  DEFAULT_POLICY,
  isValidDelayMs,
  validatePolicy,
  PolicyWatcher,
  readPolicyFile,
  writePolicyPatch,
};

if (require.main === module) {
  const [cmd, ...rest] = process.argv.slice(2);
  try {
    if (cmd === 'show') {
      const pPath = resolvePaths({ dataDir: extractDataDir(rest) || undefined }).POLICY_PATH;
      if (!fs.existsSync(pPath)) {
        console.log(JSON.stringify({ source: 'none (using daemon startup CLI defaults)', path: pPath }, null, 2));
      } else {
        console.log(JSON.stringify(JSON.parse(fs.readFileSync(pPath, 'utf8')), null, 2));
      }
      process.exit(0);
    }
    if (cmd === 'set') {
      const { patch, dataDir } = parseSetArgs(rest);
      const pPath = resolvePaths({ dataDir: dataDir || undefined }).POLICY_PATH;
      const saved = writePolicyPatch(patch, pPath);
      console.log('POLICY UPDATED ->', JSON.stringify(saved));
      process.exit(0);
    }
    if (cmd === 'clear') {
      const pPath = resolvePaths({ dataDir: extractDataDir(rest) || undefined }).POLICY_PATH;
      try { fs.rmSync(pPath); console.log('POLICY CLEARED (reverted to daemon startup CLI defaults)'); }
      catch (e) { if (e.code === 'ENOENT') console.log('POLICY ALREADY EMPTY'); else throw e; }
      process.exit(0);
    }
    console.log('usage: node MuseAutoApprove/lib/policy.cjs <show|set|clear> [options]');
    console.log('  set options: --decision allow_once|allow_session|allow_always --always --once --scope destination_domain|entity --delay <ms> --fallback-once|--no-fallback --dry|--no-dry --paused|--resume [--data-dir <dir>]');
    process.exit(cmd ? 1 : 0);
  } catch (e) {
    console.error('POLICY ERR:', e.message);
    process.exit(1);
  }
}
