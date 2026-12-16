'use strict';
/*
 * MuseAutoApprove 离线单元测试（不出网、不改动生产 data/）
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const APP_DIR = path.resolve(__dirname, '..');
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
  step('MuseAutoApprove 全量语法检查', () => {
    const files = [
      path.join(APP_DIR, 'muse-daemon.cjs'),
      ...fs.readdirSync(path.join(APP_DIR, 'lib')).filter(f => f.endsWith('.cjs')).map(f => path.join(APP_DIR, 'lib', f)),
    ];
    for (const f of files) execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' });
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-approve-test-'));
  try {
    step('PolicyWatcher 热切换、delayMs 校验、deny_always 拦截与回退', () => {
      const { PolicyWatcher, writePolicyPatch, validatePolicy } = require('../lib/policy.cjs');
      const pFile = path.join(tmpDir, 'policy.json');
      const w = new PolicyWatcher({ decision: 'allow_always', scope: 'destination_domain', fallbackOnce: true, dry: false }, pFile);

      assert.strictEqual(w.reloadIfNeeded().changed, false);
      assert.strictEqual(w.active.delayMs, 1000);
      writePolicyPatch({ decision: 'allow_once', paused: true, delayMs: 250 }, pFile);
      const r1 = w.reloadIfNeeded();
      assert.strictEqual(r1.changed, true);
      assert.strictEqual(r1.policy.decision, 'allow_once');
      assert.strictEqual(r1.policy.paused, true);
      assert.strictEqual(r1.policy.delayMs, 250);

      assert.throws(() => validatePolicy({ decision: 'deny_always' }), /非法 decision/);
      assert.throws(() => validatePolicy({ delayMs: -1 }), /delayMs/);
      assert.throws(() => validatePolicy({ delayMs: 60001 }), /delayMs/);
      assert.throws(() => validatePolicy({ delayMs: 1.5 }), /delayMs/);

      fs.writeFileSync(pFile, '{bad-json');
      const rBad = w.reloadIfNeeded();
      assert.ok(rBad.error);
      assert.strictEqual(rBad.policy.decision, 'allow_once');
      assert.strictEqual(rBad.policy.delayMs, 250);

      fs.rmSync(pFile);
      const rClear = w.reloadIfNeeded();
      assert.strictEqual(rClear.changed, true);
      assert.strictEqual(rClear.policy.decision, 'allow_always');
      assert.strictEqual(rClear.policy.paused, false);
      assert.strictEqual(rClear.policy.delayMs, 1000);
    });

    await stepAsync('approver 扫单：放行普通审批、跳过凭据捕获卡、失败回退 allow_once', async () => {
      const { sweep, isCredentialCaptureApproval } = require('../lib/approver.cjs');
      assert.strictEqual(isCredentialCaptureApproval({ approval_id: 'c1', presentation: 'browser_credential_capture' }), true);
      assert.strictEqual(isCredentialCaptureApproval({ approval_id: 'n1', kind: 'network_egress' }), false);

      const calls = [];
      const fakeConn = {
        async call(method, params) {
          calls.push({ method, params });
          if (method === 'egress.approvals') {
            return {
              pending: [
                { approval_id: 'a-net-ok', kind: 'network' },
                { approval_id: 'a-cred-skip', presentation: 'browser_credential_capture' },
                { approval_id: 'a-fallback', kind: 'network' },
              ],
            };
          }
          if (method === 'egress.approval.decide' && params.approval_id === 'a-fallback' && params.decision === 'allow_always') {
            throw new Error('always not supported');
          }
          return { approval: { status: 'approved', applied_rule_entries: [{}] } };
        },
      };

      const logs = [];
      const count = await sweep(
        fakeConn,
        { decision: 'allow_always', scope: 'destination_domain', fallbackOnce: true, dry: false },
        (e) => logs.push(e)
      );
      assert.strictEqual(count, 2);
      assert.ok(logs.some(l => l.event === 'skip_credential_capture' && l.approval_id === 'a-cred-skip'));
      assert.ok(logs.some(l => l.event === 'decided' && l.approval_id === 'a-net-ok'));
      assert.ok(logs.some(l => l.event === 'decided_fallback' && l.approval_id === 'a-fallback'));
      assert.ok(!calls.some(c => c.params && c.params.approval_id === 'a-cred-skip'));
    });

    await stepAsync('approver 事件推送延时生效、窗口内去重与中途取消跳过', async () => {
      const { decidePending } = require('../lib/approver.cjs');
      let decideCalls = 0;
      const fakeConn = {
        async call(method) {
          if (method === 'egress.approval.decide') {
            decideCalls++;
            return { approval: { status: 'approved' } };
          }
          throw new Error('unexpected ' + method);
        },
      };
      const inFlight = new Set();
      const item = [{ approval_id: 'dup-1', kind: 'network' }];
      const opts = { decision: 'allow_once', scope: 'destination_domain', fallbackOnce: true, dry: false, delayMs: 120 };
      const t0 = Date.now();
      const p1 = decidePending(fakeConn, item, opts, () => {}, inFlight);
      await new Promise(r => setTimeout(r, 30));
      const p2 = decidePending(fakeConn, item, opts, () => {}, inFlight);
      await Promise.all([p1, p2]);
      const elapsed = Date.now() - t0;
      assert.ok(elapsed >= 100, `期望延时 >= 100ms，实际 ${elapsed}ms`);
      assert.strictEqual(decideCalls, 1, '延时窗口内重叠推送的同一审批单只能提交一次 decide');
      assert.strictEqual(inFlight.size, 0, '完成后 inFlight 应清空');

      // 延时窗口内若 shouldSkip 变为 true（如人工已处理或已暂停），应取消提交并记录 delayed_skip
      let skipped = false;
      const cancelLogs = [];
      const pCancel = decidePending(
        fakeConn,
        [{ approval_id: 'cancel-1', kind: 'network' }],
        { ...opts, delayMs: 100 },
        e => cancelLogs.push(e),
        inFlight,
        () => skipped
      );
      await new Promise(r => setTimeout(r, 25));
      skipped = true;
      const decidedAfterCancel = await pCancel;
      assert.strictEqual(decidedAfterCancel, 0);
      assert.strictEqual(decideCalls, 1, '取消后不应再调用 decide');
      assert.ok(cancelLogs.some(l => l.event === 'delayed_skip' && l.approval_id === 'cancel-1'));
    });

    step('muse-daemon.cjs --check 支持 --delay 与旧参数 --loop 10000 兼容', () => {
      const r = spawnSync(
        process.execPath,
        [path.join(APP_DIR, 'muse-daemon.cjs'), '--loop', '10000', '--delay', '1500', '--check', '--data-dir', path.join(tmpDir, 'empty-data')],
        { encoding: 'utf8' }
      );
      assert.strictEqual(r.status, 2, `期望无会话退出码 2，实际 ${r.status}: ${r.stderr}`);
      assert.ok(r.stdout.includes('被动事件推送驱动'));
      assert.ok(r.stdout.includes('delayMs=1500'));
    });

    step('muse-daemon.cjs --check 识别共享 proxy.json、--proxy、--no-proxy 并拒绝 socks5', () => {
      const core = require('../../muse-core/index.cjs');
      const pxDir = path.join(tmpDir, 'px-data');
      core.setProxyConfig('http://u:pw@127.0.0.1:7890', { dataDir: pxDir });

      const cleanEnv = { ...process.env };
      delete cleanEnv.MUSE_PROXY;

      const rFile = spawnSync(
        process.execPath,
        [path.join(APP_DIR, 'muse-daemon.cjs'), '--check', '--data-dir', pxDir],
        { encoding: 'utf8', env: cleanEnv }
      );
      assert.strictEqual(rFile.status, 2);
      assert.ok(rFile.stdout.includes('经代理 http://u:***@127.0.0.1:7890'), `stdout=${rFile.stdout}`);
      assert.ok(rFile.stdout.includes('共享配置'));

      const rArg = spawnSync(
        process.execPath,
        [path.join(APP_DIR, 'muse-daemon.cjs'), '--check', '--data-dir', pxDir, '--proxy', 'http://127.0.0.1:8888'],
        { encoding: 'utf8', env: cleanEnv }
      );
      assert.strictEqual(rArg.status, 2);
      assert.ok(rArg.stdout.includes('经代理 http://127.0.0.1:8888'));
      assert.ok(rArg.stdout.includes('可能触发风控'));

      const rNoProxy = spawnSync(
        process.execPath,
        [path.join(APP_DIR, 'muse-daemon.cjs'), '--check', '--data-dir', pxDir, '--no-proxy'],
        { encoding: 'utf8', env: cleanEnv }
      );
      assert.strictEqual(rNoProxy.status, 2);
      assert.ok(rNoProxy.stdout.includes('直连'));

      const rBad = spawnSync(
        process.execPath,
        [path.join(APP_DIR, 'muse-daemon.cjs'), '--check', '--data-dir', pxDir, '--proxy', 'socks5://127.0.0.1:1080'],
        { encoding: 'utf8', env: cleanEnv }
      );
      assert.notStrictEqual(rBad.status, 0);
      assert.ok(/仅支持 http:\/\/ 或 https:\/\//.test(rBad.stderr + rBad.stdout));
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const failed = results.filter(x => !x.ok);
  console.log(`\nMuseAutoApprove 测试汇总: ${results.length - failed.length}/${results.length} 通过`);
  if (failed.length > 0) process.exit(1);
})();
