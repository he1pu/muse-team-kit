'use strict';
/*
 * 邀请与推荐码兑换（GET/POST /api/hatch/invite + POST /api/hatch/invite-code/redeem）
 * 纯官方 REST 接口，无需建立 WebSocket
 */
const { fetchMuseApi } = require('../../muse-core/lib/client.cjs');

const CODE_RE = /^[A-Z0-9]{6,16}$/;

function normalizeInviteCode(raw) {
  const code = String(raw || '').trim().toUpperCase();
  if (!CODE_RE.test(code)) {
    throw new Error(`推荐码格式无效 "${raw}"（需为 6~16 位字母或数字）`);
  }
  return code;
}

function summarizeInvite(raw) {
  return {
    invite_state: raw.invite_state || null,
    has_redeemed_invite_code: Boolean(raw.has_redeemed_invite_code),
    code: raw.code || null,
    invite_link: raw.invite_link || null,
    max_uses: raw.max_uses ?? null,
    use_count: raw.use_count ?? null,
    uses_remaining: raw.uses_remaining ?? null,
    title: raw.title || null,
    subtitle: raw.subtitle || null,
    share_text: raw.share_text || null,
    reward: raw.reward || null,
  };
}

async function getInviteStatus(opts = {}) {
  const res = await fetchMuseApi('/api/hatch/invite', opts);
  return opts.raw ? res : summarizeInvite(res);
}

async function createInviteCode(opts = {}) {
  return await fetchMuseApi('/api/hatch/invite', { ...opts, method: 'POST' });
}

/*
 * 兑换推荐码（POST /api/hatch/invite-code/redeem）
 * 业务拒绝（如 used_up / invalid / already_redeemed）统一返回结构化结果，不吞原始 reason/detail。
 */
async function redeemInviteCode(rawCode, opts = {}) {
  const code = normalizeInviteCode(rawCode);
  const body = { code, supportsRedemptionStatus: true };
  if (opts.linkInvite) body.linkInvite = String(opts.linkInvite);

  const res = await fetchMuseApi('/api/hatch/invite-code/redeem', {
    ...opts,
    method: 'POST',
    body,
    allowHttpError: true,
  });

  const json = res.json;
  if (json && typeof json === 'object' && 'success' in json) {
    if (json.success === true) {
      return {
        ok: true,
        http_status: res.status,
        code,
        redemption_status: json.redemptionStatus || 'redeemed',
        success_screen: json.successScreen || null,
        ...(opts.raw ? { raw: json } : {}),
      };
    }
    return {
      ok: false,
      http_status: res.status,
      code,
      reason: json.reason || 'unknown',
      detail: json.detail || null,
      ...(opts.raw ? { raw: json } : {}),
    };
  }

  if (!res.ok) {
    throw new Error(`/api/hatch/invite-code/redeem HTTP ${res.status}: ${String(res.text || '').slice(0, 300)}`);
  }
  return { ok: true, http_status: res.status, code, result: json !== null ? json : res.text };
}

module.exports = {
  normalizeInviteCode,
  summarizeInvite,
  getInviteStatus,
  createInviteCode,
  redeemInviteCode,
};
