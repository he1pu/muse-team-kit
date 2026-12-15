'use strict';
/*
 * 运行时审批策略管理与热加载（data/policy.json）
 *
 * 设计目标：
 *   1. muse-daemon.cjs 每轮巡检前检查 data/policy.json，变更后 <=10 秒内生效，
 *      无需重启进程或断开 Noise WebSocket，也不会打断 5 分钟会话续期。
 *   2. 白名单字段与枚举校验：热切换仅允许 allow_once / allow_session / allow_always，
 *      防止误写或提示词注入写入 deny_always 导致沙盒对外请求全失败。
 *   3. data/policy.json 不存在时自动回退为启动命令行参数（100% 向后兼容）。
 *
 * CLI 用法:
 *   node work/policy.cjs show
 *   node work/policy.cjs set [--decision allow_once|allow_session|allow_always]
 *                            [--scope destination_domain|entity]
 *                            [--fallback-once|--no-fallback]
 *                            [--dry|--no-dry] [--paused|--resume]
 *   node work/policy.cjs clear
 */
const fs = require('fs');
const paths = require('./paths.cjs');

const ALLOWED_DECISIONS = new Set(['allow_once', 'allow_session', 'allow_always']);
const ALLOWED_SCOPES = new Set(['destination_domain', 'entity']);
const ALLOWED_KEYS = new Set(['decision', 'scope', 'fallbackOnce', 'dry', 'paused', 'updatedAt']);

const DEFAULT_POLICY = {
  decision: 'allow_always',
  scope: 'destination_domain',
  fallbackOnce: true,
  dry: false,
  paused: false,
};

function normalizeBase(baseOpts = {}) {
  return {
    decision: baseOpts.decision || DEFAULT_POLICY.decision,
    scope: baseOpts.scope || DEFAULT_POLICY.scope,
    fallbackOnce: baseOpts.fallbackOnce !== undefined ? Boolean(baseOpts.fallbackOnce) : DEFAULT_POLICY.fallbackOnce,
    dry: Boolean(baseOpts.dry),
    paused: Boolean(baseOpts.paused),
  };
}

/* 严格校验 policy.json，返回合并 baseOpts 后的标准化策略 */
function validatePolicy(raw, baseOpts = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('policy.json 必须是 JSON 对象');
  }
  for (const k of Object.keys(raw)) {
    if (!ALLOWED_KEYS.has(k)) throw new Error(`不允许的策略字段: ${k}`);
  }
  const base = normalizeBase(baseOpts);
  const out = { ...base };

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
  return out;
}

function policyEquals(a, b) {
  return a.decision === b.decision &&
    a.scope === b.scope &&
    Boolean(a.fallbackOnce) === Boolean(b.fallbackOnce) &&
    Boolean(a.dry) === Boolean(b.dry) &&
    Boolean(a.paused) === Boolean(b.paused);
}

class PolicyWatcher {
  constructor(baseOpts = {}, policyPath = paths.POLICY_PATH) {
    this.baseOpts = normalizeBase(baseOpts);
    this.policyPath = policyPath;
    this.active = { ...this.baseOpts };
    this.activeSource = 'cli';
    this.lastMtimeMs = null;
    this.lastRaw = null;
    this.lastErrorKey = null;
  }

  /* 每轮巡检调用：无变化零开销；合法变更则更新 active 并返回 changed=true；非法则保留旧策略并仅报错一次 */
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
      const parsed = JSON.parse(rawText);
      const next = validatePolicy(parsed, this.baseOpts);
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

function readPolicyFile(policyPath = paths.POLICY_PATH) {
  if (!fs.existsSync(policyPath)) return null;
  const parsed = JSON.parse(fs.readFileSync(policyPath, 'utf8'));
  return validatePolicy(parsed, DEFAULT_POLICY);
}

function writePolicyPatch(patch, policyPath = paths.POLICY_PATH) {
  let current = { ...DEFAULT_POLICY };
  if (fs.existsSync(policyPath)) {
    try { current = readPolicyFile(policyPath) || current; } catch {}
  }
  const merged = validatePolicy({ ...current, ...patch }, DEFAULT_POLICY);
  const payload = { ...merged, updatedAt: new Date().toISOString() };
  const tmp = `${policyPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, policyPath);
  try { fs.chmodSync(policyPath, 0o600); } catch {}
  return payload;
}

function parseSetArgs(argv) {
  const patch = {};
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
    else throw new Error(`未知参数: ${v}`);
  }
  if (Object.keys(patch).length === 0) {
    throw new Error('请至少指定一个要修改的策略参数（如 --decision allow_once / --always / --paused / --resume）');
  }
  return patch;
}

module.exports = {
  ALLOWED_DECISIONS,
  ALLOWED_SCOPES,
  DEFAULT_POLICY,
  validatePolicy,
  PolicyWatcher,
  readPolicyFile,
  writePolicyPatch,
};

if (require.main === module) {
  const [cmd, ...rest] = process.argv.slice(2);
  try {
    if (cmd === 'show') {
      if (!fs.existsSync(paths.POLICY_PATH)) {
        console.log(JSON.stringify({ source: 'none (using daemon startup CLI defaults)', path: paths.POLICY_PATH }, null, 2));
      } else {
        console.log(JSON.stringify(JSON.parse(fs.readFileSync(paths.POLICY_PATH, 'utf8')), null, 2));
      }
      process.exit(0);
    }
    if (cmd === 'set') {
      const saved = writePolicyPatch(parseSetArgs(rest));
      console.log('POLICY UPDATED ->', JSON.stringify(saved));
      process.exit(0);
    }
    if (cmd === 'clear') {
      try { fs.rmSync(paths.POLICY_PATH); console.log('POLICY CLEARED (reverted to daemon startup CLI defaults)'); }
      catch (e) { if (e.code === 'ENOENT') console.log('POLICY ALREADY EMPTY'); else throw e; }
      process.exit(0);
    }
    console.log('usage: node work/policy.cjs <show|set|clear> [options]');
    console.log('  set options: --decision allow_once|allow_session|allow_always --always --once --scope destination_domain|entity --fallback-once|--no-fallback --dry|--no-dry --paused|--resume');
    process.exit(cmd ? 1 : 0);
  } catch (e) {
    console.error('POLICY ERR:', e.message);
    process.exit(1);
  }
}
