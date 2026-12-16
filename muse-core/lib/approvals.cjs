'use strict';
/*
 * 审批列表规范化与类型识别（MuseAutoApprove 与 MuseClient 共享同一判定口径，避免互相冲突）
 */

function extractPendingApprovals(list) {
  const raw = [
    ...((list && Array.isArray(list.pending) && list.pending) || []),
    ...((list && Array.isArray(list.pending_approvals) && list.pending_approvals) || []),
  ];
  const byId = new Map();
  for (const item of raw) {
    if (item && item.approval_id && !byId.has(item.approval_id)) {
      byId.set(item.approval_id, item);
    }
  }
  return [...byId.values()];
}

function isCredentialCaptureApproval(approval) {
  if (!approval || typeof approval !== 'object') return false;
  if (approval.credential_capture || approval.requires_credential || approval.credential_request) return true;
  const probe = [
    approval.kind,
    approval.type,
    approval.category,
    approval.action,
    approval.method,
    approval.presentation,
    approval.presentation_type,
    approval.tool_name,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return /credential_capture|credentials_vault|capture_credential|browser_credential/.test(probe);
}

function classifyApproval(item) {
  return isCredentialCaptureApproval(item) ? 'credential_capture' : 'egress';
}

module.exports = {
  extractPendingApprovals,
  isCredentialCaptureApproval,
  classifyApproval,
};
