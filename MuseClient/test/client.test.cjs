'use strict';
/*
 * MuseClient 离线单元测试（语法、高危 --confirm 护栏、审批协同逻辑、浏览器权限校验、连接器 OAuth 归一化、凭据卡片 3 步闭环）
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const CLIENT_DIR = path.resolve(__dirname, '..');
const sdk = require('../index.cjs');
const results = [];

function step(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
    console.log(`PASS  ${name}`);
  } catch (e) {
    results.push({ name, ok: false, error: e.message });
    console.error(`FAIL  ${name}: ${e.message}`);
  }
}

async function stepAsync(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS  ${name}`);
  } catch (e) {
    results.push({ name, ok: false, error: e.message });
    console.error(`FAIL  ${name}: ${e.message}`);
  }
}

(async () => {
  step('MuseClient 全量语法检查', () => {
    const files = [
      path.join(CLIENT_DIR, 'index.cjs'),
      path.join(CLIENT_DIR, 'muse-cli.cjs'),
      ...fs.readdirSync(path.join(CLIENT_DIR, 'lib')).filter(f => f.endsWith('.cjs')).map(f => path.join(CLIENT_DIR, 'lib', f)),
    ];
    for (const f of files) execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' });
  });

  await stepAsync('高危操作缺少 --confirm 时全部拦截', async () => {
    const dummyConn = { async call() { throw new Error('should not call remote'); } };
    await assert.rejects(() => sdk.chat.deleteSession(dummyConn, 's1', {}), /confirm/);
    await assert.rejects(() => sdk.permissions.resetPermissions(dummyConn, {}), /confirm/);
    await assert.rejects(() => sdk.browser.resetBrowserPermissions(dummyConn, {}), /confirm/);
    await assert.rejects(() => sdk.browser.clearBrowserCookies(dummyConn, {}), /confirm/);
    await assert.rejects(() => sdk.vault.deleteCredential(dummyConn, 'c1', {}), /confirm/);
    await assert.rejects(() => sdk.connectors.disconnectConnector(dummyConn, 'gmail', {}), /confirm/);
    await assert.rejects(() => sdk.channels.unlinkChannel(dummyConn, {}, {}), /confirm/);
    await assert.rejects(() => sdk.devices.unpairDevice(dummyConn, { nodeId: 'n1' }), /confirm/);
  });

  await stepAsync('主聊不可删除护栏', async () => {
    const conn = {
      async call(method) {
        if (method === 'sessions.list') return { sessions: [{ session_id: 'main-1', is_primary: true, is_thread: false }] };
        throw new Error('should not delete main');
      },
    };
    await assert.rejects(() => sdk.chat.deleteSession(conn, 'main-1', { confirm: true }), /主聊是固定会话/);
  });

  await stepAsync('浏览器权限校验拒绝不支持的枚举（如 page.upload=allow）', async () => {
    const conn = {
      async call(method) {
        if (method === 'connectors.permissions') {
          return {
            sections: [{
              groups: [{
                label: '写入和删除权限',
                methods: [
                  { key: 'page.download', mode: 'ask', mode_options: ['allow', 'ask', 'deny'], label: '下载文件' },
                  { key: 'page.upload', mode: 'ask', mode_options: ['ask', 'deny'], label: '上传文件' },
                ],
              }],
            }],
          };
        }
        return { ok: true };
      },
    };
    await assert.rejects(() => sdk.browser.setBrowserPermissions(conn, { 'page.upload': 'allow' }), /不支持 "allow"/);
    const ok = await sdk.browser.setBrowserPermissions(conn, { 'page.download': 'allow' });
    assert.strictEqual(ok.connector, 'browser');
    assert.ok(Array.isArray(ok.methods));
  });

  await stepAsync('连接器外部 OAuth 返回归一化 oauth_required', async () => {
    const conn = {
      async call() {
        return { action: { type: 'oauth', url: 'https://accounts.google.com/o/oauth2/auth?x=1' } };
      },
    };
    const r = await sdk.connectors.connectConnector(conn, 'gmail');
    assert.strictEqual(r.status, 'oauth_required');
    assert.ok(r.url.startsWith('https://accounts.google.com/'));
  });

  await stepAsync('安全存储卡片 3 步闭环（capture -> decide -> credential_capture_completed）', async () => {
    const seq = [];
    const conn = {
      async call(method, params) {
        seq.push({ method, params });
        if (method === 'credentials.capture') return { id: 'cred-42' };
        if (method === 'egress.approval.decide') return { approval: { status: 'approved' } };
        if (method === 'widgets.credential_capture_completed') return { ok: true };
        throw new Error('unexpected ' + method);
      },
    };
    const res = await sdk.vault.fulfillCredentialCard(conn, {
      approvalId: 'appr-9',
      url: 'https://app.example.invalid/login',
      username: 'alice',
      password: 'secret',
    });
    assert.strictEqual(res.credential_id, 'cred-42');
    assert.deepStrictEqual(seq.map(x => x.method), [
      'credentials.capture',
      'egress.approval.decide',
      'widgets.credential_capture_completed',
    ]);
    assert.strictEqual(seq[1].params.credential_id, 'cred-42');
    assert.strictEqual(seq[2].params.approval_id, 'appr-9');
  });

  await stepAsync('聊天默认 observe 模式不抢单，遇到凭据捕获卡片立即返回结构化状态', async () => {
    const calls = [];
    let emitEvent = null;
    const conn = {
      async call(method, params) {
        calls.push({ method, params });
        if (method === 'chat.stream') {
          setImmediate(() => {
            // 先推普通审批单（observe 模式不应主动 decide）
            emitEvent({ event: 'approvals.snapshot', payload: { pending: [{ approval_id: 'ap-net', kind: 'network' }] } });
            // 再推安全存储凭据捕获卡（应立刻返回 credential_card_required）
            emitEvent({ event: 'approvals.snapshot', payload: { pending: [{ approval_id: 'ap-cred', presentation: 'browser_credential_capture' }] } });
          });
          return { session_id: params.session_id, message_id: 'm-1', is_thread: true };
        }
        if (method === 'egress.approvals') {
          return { pending: [{ approval_id: 'ap-cred', presentation: 'browser_credential_capture' }] };
        }
        if (method === 'chat.history') return { chat_events: [] };
        throw new Error('unexpected call ' + method);
      },
      openStream(method, params, onEvent) {
        emitEvent = onEvent;
        return { ack: Promise.resolve({ status: 200 }), done: Promise.resolve({}), stop() {} };
      },
    };

    const r = await sdk.chat.sendMessage(conn, { sessionId: 'side-1', message: '帮我登录网站' });
    assert.strictEqual(r.status, 'credential_card_required');
    assert.strictEqual(r.pending_credential_cards.length, 1);
    assert.strictEqual(r.pending_credential_cards[0].approval_id, 'ap-cred');
    // 确认 observe 模式绝对没有调用 egress.approval.decide
    assert.ok(!calls.some(c => c.method === 'egress.approval.decide'));
  });

  await stepAsync('多步工具调用期间中间 delta.message_done 不提前结束，等 task.status=completed', async () => {
    let emitEvent = null;
    const conn = {
      async call(method, params) {
        if (method === 'chat.stream') {
          setImmediate(() => {
            emitEvent({ event: 'task.status', payload: { session_id: 'side-2', status: 'running' } });
            emitEvent({ event: 'delta.tool_start', payload: { session_id: 'side-2', tool: 'shell' } });
            emitEvent({ event: 'delta.message_done', payload: { session_id: 'side-2', text: '' } });
            setTimeout(() => {
              emitEvent({ event: 'delta.text_append', payload: { session_id: 'side-2', text: '最终完整答复' } });
              emitEvent({ event: 'task.status', payload: { session_id: 'side-2', status: 'completed' } });
            }, 30);
          });
          return { session_id: 'side-2', message_id: 'm-2', is_thread: true };
        }
        if (method === 'egress.approvals') return { pending: [] };
        if (method === 'chat.history') return { chat_events: [{ event_name: 'message.assistant', role: 'assistant', display_text: '最终完整答复' }] };
        throw new Error('unexpected ' + method);
      },
      openStream(method, params, onEvent) {
        emitEvent = onEvent;
        return { ack: Promise.resolve({ status: 200 }), done: Promise.resolve({}), stop() {} };
      },
    };
    const r = await sdk.chat.sendMessage(conn, { sessionId: 'side-2', message: '跑工具' });
    assert.strictEqual(r.status, 'completed');
    assert.strictEqual(r.reply, '最终完整答复');
  });

  step('额度摘要与推荐码格式校验', () => {
    const q = sdk.quota.summarizeSubscription({
      subscriptionType: 'FREE',
      tier: { tierId: 'hatch_free', name: 'Muse 免费版', tierCode: 'HATCH_FREE', isPaid: false },
      usage: { state: 'METERED', percentUsed: 25, resetsAt: 1797592424, quotaStatus: 'SUFFICIENT' },
      usageRowLabel: '免费版',
      usageRowValueLabel: '已使用 25%',
      statusSubtitle: '周限额重置时间：12月18日',
      topupBalance: 30000000,
      topupTotal: 40000000,
      topupRowLabel: '额外的使用额度',
      topupRowValueLabel: '已使用 25%',
      topupEligible: true,
    });
    assert.strictEqual(q.free_quota.percent_used, 25);
    assert.strictEqual(q.extra_quota.balance, 30000000);
    assert.strictEqual(q.extra_quota.percent_used, 25);

    assert.strictEqual(sdk.invite.normalizeInviteCode(' abc123 '), 'ABC123');
    assert.throws(() => sdk.invite.normalizeInviteCode('bad!'), /推荐码格式无效/);
  });

  await stepAsync('CLI proxy set/get/clear 与 auth status 代理状态共享及参数校验', async () => {
    const { runCommand } = require('../muse-cli.cjs');
    const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-client-proxy-'));
    const prevEnv = process.env.MUSE_PROXY;
    delete process.env.MUSE_PROXY;
    try {
      const setRes = await runCommand(['proxy', 'set', 'http://u:pw@127.0.0.1:7890', '--data-dir', tmpDataDir]);
      assert.strictEqual(setRes.ok, true);
      assert.strictEqual(setRes.file_proxy, 'http://u:***@127.0.0.1:7890');
      assert.strictEqual(setRes.effective_source, 'file');
      assert.strictEqual(setRes.shared_with_auto_approve, true);

      const getRes = await runCommand(['proxy', 'get', '--data-dir', tmpDataDir]);
      assert.strictEqual(getRes.proxy, 'http://u:***@127.0.0.1:7890');
      assert.strictEqual(getRes.source, 'file');

      const authRes = await runCommand(['auth', 'status', '--data-dir', tmpDataDir]);
      assert.strictEqual(authRes.proxy, 'http://u:***@127.0.0.1:7890');
      assert.strictEqual(authRes.proxy_source, 'file');

      const clearRes = await runCommand(['proxy', 'clear', '--data-dir', tmpDataDir]);
      assert.strictEqual(clearRes.ok, true);
      assert.strictEqual(clearRes.removed, true);
      assert.strictEqual(clearRes.effective_proxy, 'direct');

      await assert.rejects(() => runCommand(['auth', 'status', '--proxy']), /--proxy 需要指定代理地址/);
    } finally {
      if (prevEnv === undefined) delete process.env.MUSE_PROXY;
      else process.env.MUSE_PROXY = prevEnv;
      fs.rmSync(tmpDataDir, { recursive: true, force: true });
    }
  });

  const failed = results.filter(x => !x.ok);
  console.log(`\nMuseClient 测试汇总: ${results.length - failed.length}/${results.length} 通过`);
  if (failed.length > 0) process.exit(1);
})();
