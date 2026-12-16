'use strict';
/*
 * 外联审批决策模块（支持事件推送列表直接批复，以及 --once / 恢复暂停时的单次拉取）
 * 单一职责：过滤安全存储凭据捕获卡片、去重在途审批单、按延时等待并校验取消状态、提交决策与 allow_once 回退
 */
const { extractPendingApprovals, isCredentialCaptureApproval } = require('../../muse-core/lib/approvals.cjs');

function buildDecideParams(id, opts) {
  const p = { approval_id: id, decision: opts.decision };
  if ((opts.decision === 'allow_always' || opts.decision === 'deny_always') && opts.scope) {
    p.always_scope = opts.scope;
    if (opts.decision === 'allow_always') p.allow_always_scope = opts.scope;
  }
  return p;
}

async function decideOne(conn, id, opts, delayMs, log, inFlight, shouldSkip) {
  try {
    if (delayMs > 0) {
      await new Promise(r => setTimeout(r, delayMs));
    }
    if (typeof shouldSkip === 'function' && shouldSkip(id)) {
      log({ event: 'delayed_skip', approval_id: id, delay_ms: delayMs }, true);
      return 0;
    }
    const r = await conn.call('egress.approval.decide', buildDecideParams(id, opts));
    const a = (r && r.approval) || {};
    log({
      event: 'decided',
      approval_id: id,
      decision: opts.decision,
      scope: opts.scope,
      delay_ms: delayMs,
      status: a.status,
      applied_rules: Array.isArray(a.applied_rule_entries) ? a.applied_rule_entries.length : null,
    }, true);
    return 1;
  } catch (e) {
    log({ event: 'decide_error', approval_id: id, delay_ms: delayMs, error: e.message }, true);
    if (opts.fallbackOnce && opts.decision !== 'allow_once') {
      try {
        const r2 = await conn.call('egress.approval.decide', { approval_id: id, decision: 'allow_once' });
        log({ event: 'decided_fallback', approval_id: id, delay_ms: delayMs, status: (r2 && r2.approval && r2.approval.status) || null }, true);
        return 1;
      } catch (e2) {
        log({ event: 'fallback_error', approval_id: id, delay_ms: delayMs, error: e2.message }, true);
      }
    }
    return 0;
  } finally {
    inFlight.delete(id);
  }
}

async function decidePending(conn, pending, opts, log = () => {}, inFlight = new Set(), shouldSkip = null) {
  if (!Array.isArray(pending) || pending.length === 0) return 0;

  const fresh = pending.filter(item => item && item.approval_id && !inFlight.has(item.approval_id));
  if (fresh.length === 0) return 0;

  log({ event: 'pending_found', count: fresh.length, ids: fresh.map(p => p.approval_id) }, true);
  const delayMs = Number.isInteger(opts.delayMs) && opts.delayMs > 0 ? opts.delayMs : 0;

  // 在任何 await 之前同步标记 inFlight，避免延时窗口内重复推送的快照重复批单
  const actionableIds = [];
  for (const item of fresh) {
    const id = item.approval_id;
    if (isCredentialCaptureApproval(item)) {
      log({ event: 'skip_credential_capture', approval_id: id }, true);
      continue;
    }
    if (opts.dry) {
      log({ event: 'dry_skip', approval_id: id, would_decide: opts.decision, scope: opts.scope, delay_ms: delayMs }, true);
      continue;
    }
    inFlight.add(id);
    actionableIds.push(id);
  }

  if (actionableIds.length === 0) return 0;
  const counts = await Promise.all(
    actionableIds.map(id => decideOne(conn, id, opts, delayMs, log, inFlight, shouldSkip))
  );
  return counts.reduce((sum, n) => sum + n, 0);
}

async function sweep(conn, opts, log = () => {}, inFlight = new Set(), shouldSkip = null) {
  let list;
  try {
    list = await conn.call('egress.approvals', {});
  } catch (e) {
    log({ event: 'list_error', error: e.message }, true);
    throw e;
  }
  const pending = extractPendingApprovals(list);
  if (pending.length === 0) {
    log({ event: 'heartbeat', pending: 0 }, true);
    return 0;
  }
  return await decidePending(conn, pending, opts, log, inFlight, shouldSkip);
}

module.exports = {
  extractPendingApprovals,
  isCredentialCaptureApproval,
  buildDecideParams,
  decidePending,
  sweep,
};
