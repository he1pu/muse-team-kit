'use strict';
/*
 * 安装后本地自测（不出网、不发邮件、不改动生产 data/）
 * 用法: npm test  或  node work/self-test.cjs
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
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
  // 1. Node 版本检查 (>= 20.18)
  step('Node.js 版本 >= 20.18', () => {
    const [maj, min] = process.versions.node.split('.').map(Number);
    assert.ok(maj > 20 || (maj === 20 && min >= 18), `当前版本 ${process.versions.node} 过低`);
  });

  // 2. 全量脚本语法检查
  step('全量 .cjs 脚本语法检查', () => {
    const files = [
      path.join(ROOT, 'muse-daemon.cjs'),
      ...fs.readdirSync(path.join(ROOT, 'work'))
        .filter(f => f.endsWith('.cjs'))
        .map(f => path.join(ROOT, 'work', f)),
    ];
    for (const f of files) {
      execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' });
    }
  });

  // 3. 依赖加载检查（提示未安装时先 npm install）
  let depsOk = false;
  step('npm 依赖加载 (undici / ws / https-proxy-agent / sodium-native)', () => {
    for (const pkg of ['undici', 'ws', 'https-proxy-agent', 'sodium-native']) {
      try {
        require(pkg);
      } catch (e) {
        throw new Error(`缺少依赖 ${pkg}，请先在 MuseAutoApprove/ 下运行 npm install (${e.code || e.message})`);
      }
    }
    depsOk = true;
  });

  // 4. 密码信封加密测试（验证 sodium-native + WebCrypto AES-GCM 可用）
  if (depsOk) {
    await stepAsync('sodium-native + AES-GCM 密码信封构造', async () => {
      const { buildBlob } = require('./login-lib.cjs');
      const sodi = require('sodium-native');
      const pk = Buffer.alloc(sodi.crypto_box_PUBLICKEYBYTES);
      const sk = Buffer.alloc(sodi.crypto_box_SECRETKEYBYTES);
      sodi.crypto_box_keypair(pk, sk);
      const blob = await buildBlob('test-secret', pk.toString('hex'), 1, 1700000000);
      assert.ok(blob.startsWith('#PWD_BROWSER:5:1700000000:'), '密码信封前缀不匹配');
    });
  }

  // 5. Noise XX 协议与帧编解码检查
  step('Noise XX 与 Protobuf 编解码自检', () => {
    const { NoiseXXInitiator, pbVarint, pbRead, pbGet, pbConcatFields } = require('./muse-noise.cjs');
    const xx = new NoiseXXInitiator();
    xx.initialize();
    const m1 = xx.writeMessage1(new Uint8Array(0));
    assert.strictEqual(m1.length, 32); // ephPub(32B) + 未加密空 payload(0B)
    const encoded = pbConcatFields([pbVarint(1, 42)]);
    const fields = pbRead(encoded);
    assert.strictEqual(pbGet(fields, 1)[0].v, 42n);
  });

  // 6. 隔离测试 PolicyWatcher 热加载与安全校验（写临时目录，不碰 data/）
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maa-selftest-'));
  try {
    step('PolicyWatcher 热切换与 deny_always 拦截', () => {
      const { PolicyWatcher, writePolicyPatch, validatePolicy } = require('./policy.cjs');
      const pFile = path.join(tmpDir, 'policy.json');
      const w = new PolicyWatcher({ decision: 'allow_always', scope: 'destination_domain', fallbackOnce: true, dry: false }, pFile);

      assert.strictEqual(w.reloadIfNeeded().changed, false);
      writePolicyPatch({ decision: 'allow_once', paused: true }, pFile);
      const r1 = w.reloadIfNeeded();
      assert.strictEqual(r1.changed, true);
      assert.strictEqual(r1.policy.decision, 'allow_once');
      assert.strictEqual(r1.policy.paused, true);

      assert.throws(() => validatePolicy({ decision: 'deny_always' }), /非法 decision/);

      fs.writeFileSync(pFile, '{invalid-json');
      const rBad = w.reloadIfNeeded();
      assert.ok(rBad.error);
      assert.strictEqual(rBad.policy.decision, 'allow_once');

      fs.rmSync(pFile);
      const rClear = w.reloadIfNeeded();
      assert.strictEqual(rClear.changed, true);
      assert.strictEqual(rClear.policy.decision, 'allow_always');
      assert.strictEqual(rClear.policy.paused, false);
    });

    // 7. 隔离测试 login-guard 错误判定
    step('login-guard 熔断判定规则', () => {
      const guard = require('./login-guard.cjs');
      assert.strictEqual(guard.isBlockingError(new Error('confirm-otp 400: invalidCode')), true);
      assert.strictEqual(guard.isBlockingError(new Error('send-otp 429: tooManyAttempts')), true);
      assert.strictEqual(guard.isBlockingError(new Error('network ECONNRESET')), false);
      const noCred = Object.assign(new Error('none'), { code: 'NO_CREDENTIALS' });
      assert.strictEqual(guard.isBlockingError(noCred), false);
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 8. muse-daemon --check 命令行可执行性（仅当依赖就位时运行）
  if (depsOk) {
    step('muse-daemon.cjs --check 本地体检可执行', () => {
      const r = spawnSync(process.execPath, [path.join(ROOT, 'muse-daemon.cjs'), '--check'], { encoding: 'utf8' });
      assert.ok(r.status === 0 || r.status === 2, `期望退出码 0 或 2，实际 ${r.status}: ${r.stderr}`);
      assert.ok(r.stdout.includes('muse-daemon 体检'), '输出缺少体检标题');
    });
  }

  const failed = results.filter(x => !x.ok);
  console.log(`\n自测汇总: ${results.length - failed.length}/${results.length} 通过`);
  if (failed.length > 0) process.exit(1);
})();
