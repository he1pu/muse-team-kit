'use strict';
/*
 * 额度查询（免费额度 + 额外的使用额度）
 * 走 muse.ai 官方 Next.js Server Action `fetchSubscriptionAction`（支持部署 hash 漂移自动重发现，无需 WebSocket）
 */
const { callServerAction } = require('../../muse-core/lib/client.cjs');

const FETCH_SUBSCRIPTION_ACTION_ID = '40b8543b16fd341fb0eabb78dda06647b09e0e8472';

function summarizeSubscription(sub) {
  if (!sub || typeof sub !== 'object') return null;
  const usage = sub.usage || {};
  const tier = sub.tier || {};
  const topupTotal = typeof sub.topupTotal === 'number' ? sub.topupTotal : 0;
  const topupBalance = typeof sub.topupBalance === 'number' ? sub.topupBalance : 0;
  const topupPercentUsed = topupTotal > 0
    ? Math.max(0, Math.min(100, Math.round(((topupTotal - topupBalance) / topupTotal) * 100)))
    : 0;

  return {
    subscription_type: sub.subscriptionType || null,
    tier: {
      id: tier.tierId || null,
      name: tier.name || null,
      code: tier.tierCode || null,
      is_paid: Boolean(tier.isPaid),
    },
    free_quota: {
      label: sub.usageRowLabel || null,
      value_label: sub.usageRowValueLabel || null,
      state: usage.state || null,
      percent_used: usage.percentUsed ?? null,
      quota_status: usage.quotaStatus || null,
      resets_at: usage.resetsAt || null,
      resets_at_iso: usage.resetsAt ? new Date(usage.resetsAt * 1000).toISOString() : null,
      status_subtitle: sub.statusSubtitle || null,
      footer: sub.usageRowFooter || null,
    },
    extra_quota: {
      label: sub.topupRowLabel || null,
      value_label: sub.topupRowValueLabel || null,
      eligible: Boolean(sub.topupEligible),
      balance: topupBalance,
      total: topupTotal,
      percent_used: topupPercentUsed,
    },
  };
}

async function getQuota(opts = {}) {
  const res = await callServerAction(
    FETCH_SUBSCRIPTION_ACTION_ID,
    [{ includeAgreement: Boolean(opts.includeAgreement) }],
    {
      ...opts,
      actionName: 'fetchSubscriptionAction',
      pagePath: '/',
    }
  );
  if (!res || res.success === false) {
    throw new Error('查询额度失败: ' + ((res && res.error) || JSON.stringify(res)));
  }
  if (opts.raw) return res.subscription;
  return summarizeSubscription(res.subscription);
}

module.exports = {
  FETCH_SUBSCRIPTION_ACTION_ID,
  summarizeSubscription,
  getQuota,
};
