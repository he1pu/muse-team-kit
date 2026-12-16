'use strict';
/*
 * 审批查询、分类与手动决策（按需调用；已跑 MuseAutoApprove 时默认无需手动介入）
 */
const {
  extractPendingApprovals,
  isCredentialCaptureApproval,
  classifyApproval,
} = require('../../muse-core/lib/approvals.cjs');

async function listApprovals(conn) {
  const res = await conn.call('egress.approvals', {});
  const pending = extractPendingApprovals(res).map(item => ({
    ...item,
    category: classifyApproval(item),
  }));
  return {
    pending,
    egress_pending: pending.filter(x => x.category === 'egress'),
    credential_pending: pending.filter(x => x.category === 'credential_capture'),
    recent: (res && (res.recent || res.recent_approvals)) || [],
  };
}

async function getApproval(conn, approvalId) {
  if (!approvalId) throw new Error('missing approvalId');
  const res = await conn.call('egress.approval', { approval_id: approvalId });
  const a = (res && res.approval) || res;
  return { ...res, category: classifyApproval(a) };
}

async function approvalHistory(conn, opts = {}) {
  const params = {};
  if (opts.cursor) params.cursor = opts.cursor;
  if (opts.limit) params.limit = opts.limit;
  return await conn.call('egress.approval.history', params);
}

async function decideApproval(conn, opts = {}) {
  const { approvalId, decision, scope, credentialId, reason, notificationChannel } = opts;
  if (!approvalId) throw new Error('missing approvalId');
  if (!decision) throw new Error('missing decision');
  const params = { approval_id: approvalId, decision };
  if ((decision === 'allow_always' || decision === 'deny_always') && scope) {
    params.always_scope = scope;
    if (decision === 'allow_always') params.allow_always_scope = scope;
  }
  if (credentialId) params.credential_id = credentialId;
  if (reason) params.reason = reason;
  if (notificationChannel) params.notification_channel = notificationChannel;
  return await conn.call('egress.approval.decide', params);
}

module.exports = {
  extractPendingApprovals,
  isCredentialCaptureApproval,
  classifyApproval,
  listApprovals,
  getApproval,
  approvalHistory,
  decideApproval,
};
