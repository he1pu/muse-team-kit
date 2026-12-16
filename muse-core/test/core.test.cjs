'use strict';
/*
 * muse-core 离线单元测试（不出网、不发邮件、不碰生产 data/）
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const CORE_DIR = path.resolve(__dirname, '..');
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
  step('Node.js 版本 >= 20.18', () => {
    const [maj, min] = process.versions.node.split('.').map(Number);
    assert.ok(maj > 20 || (maj === 20 && min >= 18), `当前版本 ${process.versions.node} 过低`);
  });

  step('muse-core 全量语法检查', () => {
    const files = [
      path.join(CORE_DIR, 'index.cjs'),
      ...fs.readdirSync(path.join(CORE_DIR, 'lib')).filter(f => f.endsWith('.cjs')).map(f => path.join(CORE_DIR, 'lib', f)),
    ];
    for (const f of files) execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' });
  });

  let depsOk = false;
  step('npm 依赖加载 (undici / ws / https-proxy-agent / sodium-native)', () => {
    for (const pkg of ['undici', 'ws', 'https-proxy-agent', 'sodium-native']) require(pkg);
    depsOk = true;
  });

  if (depsOk) {
    await stepAsync('sodium-native + AES-GCM 密码信封构造', async () => {
      const { buildBlob } = require('../lib/auth.cjs');
      const sodi = require('sodium-native');
      const pk = Buffer.alloc(sodi.crypto_box_PUBLICKEYBYTES);
      const sk = Buffer.alloc(sodi.crypto_box_SECRETKEYBYTES);
      sodi.crypto_box_keypair(pk, sk);
      const blob = await buildBlob('test-secret', pk.toString('hex'), 1, 1700000000);
      assert.ok(blob.startsWith('#PWD_BROWSER:5:1700000000:'));
    });
  }

  step('Noise XX + Protobuf 编解码', () => {
    const { NoiseXXInitiator, pbVarint, pbRead, pbGet, pbConcatFields } = require('../lib/noise.cjs');
    const xx = new NoiseXXInitiator();
    xx.initialize();
    assert.strictEqual(xx.writeMessage1(new Uint8Array(0)).length, 32);
    const fields = pbRead(pbConcatFields([pbVarint(1, 42)]));
    assert.strictEqual(pbGet(fields, 1)[0].v, 42n);
  });

  step('路由构造与路径参数替换', () => {
    const { buildRequest, ROUTES } = require('../lib/client.cjs');
    const r = buildRequest(ROUTES['egress.approval.decide'], { approval_id: 'a/b', decision: 'allow_once' });
    assert.strictEqual(r.httpMethod, 'POST');
    assert.strictEqual(r.path, '/approvals/a%2Fb/decide');
    assert.strictEqual(r.service, 'sentinel');
    assert.deepStrictEqual(JSON.parse(Buffer.from(r.body).toString('utf8')), { decision: 'allow_once' });

    const g = buildRequest(ROUTES['chat.history'], { session_id: 's1', limit: 20 });
    assert.strictEqual(g.httpMethod, 'GET');
    assert.strictEqual(g.path, '/chat/history?session_id=s1&limit=20');
  });

  await stepAsync('MuseConnection 多路复用与 NDJSON 跨分片 UTF-8 流解析', async () => {
    const { MuseConnection } = require('../lib/client.cjs');
    const sent = [];
    const fakeWs = {
      send(frame) { sent.push(frame); },
      close() {},
      onmessage: null,
      onclose: null,
      onerror: null,
    };
    let nextSid = 1n;
    const fakeTransport = {
      encryptHttpRequest(req) {
        const sid = nextSid++;
        return { streamId: sid, frames: [Buffer.from(JSON.stringify({ sid: sid.toString(), path: req.path }))] };
      },
      encryptStreamReset(sid) { return [Buffer.from('reset:' + sid.toString())]; },
      decryptFrame(buf) { return JSON.parse(Buffer.from(buf).toString('utf8')); },
    };
    const conn = new MuseConnection(fakeWs, fakeTransport, { vmId: 'vm1', vmName: 'vm1' });

    // 同时打开一个流式调用 + 一个普通 RPC，验证 streamId 互不干扰
    const events = [];
    const st = conn.openStream('chat.stream', { message: 'hi' }, e => events.push(e));
    const rpcP = conn.call('vm.health', {});

    const sendFake = (obj) => {
      const b = Buffer.from(JSON.stringify(obj));
      fakeWs.onmessage({ data: b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) });
    };

    // 先回 stream 2 (vm.health)
    sendFake({ streamId: '2', type: 'response', status: 200, headers: [], body: [...Buffer.from(JSON.stringify({ ok: true, result: { healthy: true } }))], endBody: true });
    const health = await rpcP;
    assert.deepStrictEqual(health, { healthy: true });

    // 再分片回 stream 1 (含跨 chunk 的中文 UTF-8 字节)
    const line1 = Buffer.from(JSON.stringify({ ok: true, result: { subscribed: true } }) + '\n');
    const line2 = Buffer.from(JSON.stringify({ type: 'delta.text_append', text: '你好世界' }) + '\n');
    const splitAt = line2.indexOf(0xe4) + 1; // 故意把中文 UTF-8 截断在字节中间
    sendFake({ streamId: '1', type: 'response', status: 200, headers: [], body: [...line1], endBody: false });
    const ack = await st.ack;
    assert.deepStrictEqual(ack, { subscribed: true });
    sendFake({ streamId: '1', type: 'bodyChunk', data: [...line2.subarray(0, splitAt)], endBody: false });
    sendFake({ streamId: '1', type: 'bodyChunk', data: [...line2.subarray(splitAt)], endBody: true });
    await st.done;
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].text, '你好世界');
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-core-test-'));
  try {
    step('login-guard 熔断与隔离目录', () => {
      const { createLoginGuard, isBlockingError } = require('../lib/login-guard.cjs');
      assert.strictEqual(isBlockingError(new Error('confirm-otp 400: invalidCode')), true);
      assert.strictEqual(isBlockingError(new Error('send-otp 429: tooManyAttempts')), true);
      assert.strictEqual(isBlockingError(new Error('network ECONNRESET')), false);
      const g = createLoginGuard({ dataDir: tmpDir, maxAttempts: 1 });
      assert.strictEqual(g.isBlocked(), false);
      g.tripBlock('test_reason', 'detail', () => {});
      assert.strictEqual(g.isBlocked(), true);
      assert.strictEqual(g.readMarker().reason, 'test_reason');
    });

    step('paths 路径解析与原子写入 600 权限', () => {
      const { resolvePaths, writeSecretJson } = require('../lib/paths.cjs');
      const p = resolvePaths({ dataDir: path.join(tmpDir, 'd'), logDir: path.join(tmpDir, 'l') });
      writeSecretJson(p.COOKIE_PATH, [{ name: 'hatch_sess', value: 'x'.repeat(20) }]);
      const mode = fs.statSync(p.COOKIE_PATH).mode & 0o777;
      assert.strictEqual(mode, 0o600);
    });

    step('注册生日格式化、姓名拆分与 Flight 响应解析', () => {
      const { normalizeBirthday, resolveRegistrationName } = require('../lib/auth.cjs');
      const { parseFlightActionResponse } = require('../lib/client.cjs');
      assert.strictEqual(normalizeBirthday('1996.6.19'), '1996-06-19');
      assert.strictEqual(normalizeBirthday('1996/06/19'), '1996-06-19');
      assert.throws(() => normalizeBirthday('1996.02.31'), /无效日历日期/);
      assert.deepStrictEqual(resolveRegistrationName({ name: 'Ma Liang' }), { firstName: 'Ma', lastName: 'Liang' });
      const parsed = parseFlightActionResponse('0:{"a":"$@1"}\n1:{"success":true,"subscription":{"topupBalance":40000000}}\n');
      assert.strictEqual(parsed.success, true);
      assert.strictEqual(parsed.subscription.topupBalance, 40000000);
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const failed = results.filter(x => !x.ok);
  console.log(`\nmuse-core 测试汇总: ${results.length - failed.length}/${results.length} 通过`);
  if (failed.length > 0) process.exit(1);
})();
