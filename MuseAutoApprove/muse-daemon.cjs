'use strict';
/*
 * MuseAutoApprove 守护进程 v2.1（被动事件推送驱动，基于 muse-core 公共底层）
 *
 * 运行机制：
 *   - 通过 chat.subscribe({}) 监听服务端实时推送的 approvals.snapshot 事件，收到待审批单即刻批复（零高频轮询）；
 *   - 每 2 秒本地检查一次 stop 文件与 data/policy.json 热切换（不出网）；
 *   - 每 5 分钟滚动续期 hatch_sess 并执行一次 connection.ping 保活探测；
 *   - 断线自动重连；兼容旧版 --loop <ms> 启动参数（忽略轮询周期，平滑兼容旧 systemd 配置）。
 *
 * 用法:
 *   node MuseAutoApprove/muse-daemon.cjs                 # 常驻被动推送模式（默认 --always --fallback-once --delay 1000）
 *   node MuseAutoApprove/muse-daemon.cjs --once          # 单次拉取并批复当前待审批单后退出
 *   node MuseAutoApprove/muse-daemon.cjs --check         # 本地体检（不出网）
 *   node MuseAutoApprove/muse-daemon.cjs --smoke         # 真测一次密码自动登录链路后退出
 *   可选: --decision xxx / --scope xxx / --delay <ms> / --proxy <url> / --no-proxy / --fallback-once / --no-fallback / --dry / --data-dir <dir> / --log-dir <dir>
 */
const fs = require('fs');
const core = require('../muse-core/index.cjs');
const { PolicyWatcher, MAX_DELAY_MS } = require('./lib/policy.cjs');
const { extractPendingApprovals, decidePending, sweep } = require('./lib/approver.cjs');

const LOCAL_TICK_MS = 2000;
const TOUCH_MS = 5 * 60 * 1000;
const LOG_TRIM_MS = 60 * 60 * 1000;
const LOG_MAX_BYTES = 10 * 1024 * 1024;

function parseArgs(argv) {
  const a = {
    mode: 'push',
    legacyLoopArg: false,
    decision: 'allow_always',
    scope: 'destination_domain',
    fallbackOnce: true,
    dry: false,
    delayMs: 1000,
    check: false,
    smoke: false,
    proxy: '',
    noProxy: false,
    dataDir: '',
    logDir: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === '--once') a.mode = 'once';
    else if (v === '--check') a.check = true;
    else if (v === '--smoke') a.smoke = true;
    else if (v === '--loop') {
      // 兼容旧版启动参数（v2.1 已改为纯事件推送，不再高频轮询）
      a.mode = 'push';
      a.legacyLoopArg = true;
      if (argv[i + 1] && /^\d+$/.test(argv[i + 1])) i++;
    } else if (v === '--decision') a.decision = argv[++i];
    else if (v === '--always') { a.decision = 'allow_always'; if (!a.scope) a.scope = 'destination_domain'; }
    else if (v === '--scope') a.scope = argv[++i];
    else if (v === '--delay') {
      const raw = argv[++i];
      if (raw === undefined || !/^\d+$/.test(raw)) {
        throw new Error(`--delay 需要 0~${MAX_DELAY_MS} 的非负整数（毫秒）`);
      }
      const n = parseInt(raw, 10);
      if (n < 0 || n > MAX_DELAY_MS) throw new Error(`--delay 超出范围（0~${MAX_DELAY_MS} 毫秒）`);
      a.delayMs = n;
    }
    else if (v === '--fallback-once') a.fallbackOnce = true;
    else if (v === '--no-fallback') a.fallbackOnce = false;
    else if (v === '--dry') a.dry = true;
    else if (v === '--no-proxy') a.noProxy = true;
    else if (v === '--proxy') {
      const raw = argv[++i];
      if (!raw || raw.startsWith('--')) throw new Error('--proxy 需要指定代理地址（如 http://127.0.0.1:7890）');
      a.proxy = core.normalizeProxyUrl(raw);
    } else if (v.startsWith('--proxy=')) {
      a.proxy = core.normalizeProxyUrl(v.slice('--proxy='.length));
    }
    else if (v === '--data-dir') a.dataDir = argv[++i] || '';
    else if (v === '--log-dir') a.logDir = argv[++i] || '';
  }
  if ((a.decision === 'allow_always' || a.decision === 'deny_always') && !a.scope) a.scope = 'destination_domain';
  return a;
}

function trimLog(file) {
  try {
    const st = fs.statSync(file);
    if (st.size <= LOG_MAX_BYTES) return;
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const kept = [];
    let bytes = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
      const lineBytes = Buffer.byteLength(lines[i], 'utf8') + 1;
      if (bytes + lineBytes > LOG_MAX_BYTES) break;
      kept.push(lines[i]);
      bytes += lineBytes;
    }
    kept.reverse();
    fs.writeFileSync(file, kept.join('\n') + '\n');
  } catch {}
}

(async () => {
  const opts = parseArgs(process.argv.slice(2));
  const dirOpts = {
    dataDir: opts.dataDir || undefined,
    logDir: opts.logDir || undefined,
    ...(opts.noProxy ? { noProxy: true } : (opts.proxy ? { proxy: opts.proxy } : {})),
  };
  const paths = core.resolvePaths(dirOpts);
  core.ensureDir(paths.DATA_DIR);
  core.ensureDir(paths.LOG_DIR);
  const guard = core.createLoginGuard(dirOpts);

  function log(obj, toAlog) {
    const line = JSON.stringify({ ts: Date.now(), ...obj });
    try { fs.appendFileSync(paths.DAEMON_LOG_PATH, line + '\n'); } catch {}
    if (toAlog) { try { fs.appendFileSync(paths.AUTO_APPROVE_LOG_PATH, line + '\n'); } catch {} }
    console.log(line);
  }

  const guardedLogin = (o) => guard.guardedLogin(
    core.login,
    { ...dirOpts, ...o },
    x => log(typeof x === 'object' ? x : { event: 'guard', msg: String(x) })
  );

  function blockedExit(e) {
    if (e && e.code === 'LOGIN_BLOCKED') {
      log({ event: 'login_blocked_exit', exit: guard.BLOCK_EXIT, marker: guard.MARKER, error: e.message });
      process.exit(guard.BLOCK_EXIT);
    }
  }

  function needsLogin(e) {
    const s = String((e && e.message) || e);
    if (guard.isVmAuthNoMatch(e)) blockedExit(guard.tripBlock('vm_auth_no_match', s, x => log(x)));
    return /ENOENT|token (401|403)|unauthor|forbidden|invalid session|缺少有效的 hatch_sess/i.test(s);
  }

  async function connectWithHeal() {
    let lastErr = null;
    for (let i = 1; i <= 4; i++) {
      try {
        return await core.connect(dirOpts);
      } catch (e) {
        lastErr = e;
        log({ event: 'connect_retry', attempt: i, error: e.message });
        if (needsLogin(e)) {
          try {
            const r = await guardedLogin({ log: m => log({ event: 'login', msg: m }) });
            log({ event: 'auto_login_ok', frlAccountId: r.frlAccountId, credentialSource: r.source });
          } catch (e2) {
            log({ event: 'auto_login_error', error: e2.message, code: e2.code || null });
            if (e2.code === 'NO_CREDENTIALS') throw e2;
            blockedExit(e2);
          }
        }
        await new Promise(r => setTimeout(r, 2000));
      }
    }
    throw lastErr;
  }

  if (!opts.check && guard.isBlocked()) {
    console.error(`LOGIN_BLOCKED marker present (${guard.MARKER}): ${JSON.stringify(guard.readMarker())}\nrefusing to start; after manual login: ${guard.CLEAR_HINT}`);
    process.exit(guard.BLOCK_EXIT);
  }

  /* ---- 体检模式（不出网） ---- */
  if (opts.check) {
    let credInfo = null;
    let credErr = null;
    try {
      const c = core.resolveCredentials(dirOpts);
      credInfo = { email: c.email, source: c.source };
    } catch (e) { credErr = e; }
    const st = core.sessionStatus(dirOpts);
    const srcMap = { env: '环境变量 MUSE_USER/MUSE_PASSWORD', file: paths.CRED_PATH, mixed: '环境变量+文件混合', argument: '命令行参数' };
    const proxySrcMap = { file: '共享配置 ' + paths.PROXY_CONFIG_PATH, env: '环境变量 MUSE_PROXY', argument: '命令行参数', direct: '默认直连' };
    let proxyInfo = null;
    let proxyErr = null;
    try { proxyInfo = core.resolveProxy(dirOpts); } catch (e) { proxyErr = e; }
    let fileProxyInfo = null;
    try { fileProxyInfo = core.readProxyConfig(dirOpts); } catch {}
    console.log('--- muse-daemon 体检（本地，不出网） ---');
    console.log('模式: 被动事件推送驱动（chat.subscribe -> approvals.snapshot，无高频轮询）');
    console.log('数据目录: ' + paths.DATA_DIR);
    if (proxyErr) {
      console.log('网络: 异常（' + proxyErr.message + '）');
    } else {
      console.log('网络: ' + (proxyInfo.masked ? '经代理 ' + proxyInfo.masked : '直连') + ' (来源: ' + (proxySrcMap[proxyInfo.source] || proxyInfo.source) + ')');
      const fileUrl = fileProxyInfo && fileProxyInfo.exists ? fileProxyInfo.url : null;
      if ((proxyInfo.source === 'env' || proxyInfo.source === 'argument') && proxyInfo.url !== fileUrl) {
        console.log('提示: 当前代理未写入共享 ' + paths.PROXY_CONFIG_PATH + '，若与 MuseClient 网络出口不一致可能触发风控；建议改用 proxy.json 统一设置。');
      }
    }
    if (credInfo) console.log('凭据: OK (' + credInfo.email + '，来源: ' + (srcMap[credInfo.source] || credInfo.source) + ')');
    else console.log('凭据: 缺失 (' + (credErr && credErr.code === 'NO_CREDENTIALS' ? '无密码凭据；若用邮箱 OTP 登录可忽略' : credErr.message) + ')');
    console.log('会话: ' + (!st.cookieFile ? '无 cookies.json（需要登录）'
      : !st.session ? 'cookies.json 存在但无 hatch_sess（需要登录）'
      : st.expired ? 'hatch_sess 已过期（需要重新登录）'
      : 'OK（' + core.daysText(st) + '）'));
    const pw = new PolicyWatcher(opts, paths.POLICY_PATH);
    const pr = pw.reloadIfNeeded();
    console.log('策略: ' + (pr.error ? 'policy.json 解析异常（' + pr.error + '）'
      : `decision=${pr.policy.decision} scope=${pr.policy.scope} delayMs=${pr.policy.delayMs} fallbackOnce=${pr.policy.fallbackOnce} dry=${pr.policy.dry} paused=${pr.policy.paused} (来源: ${pr.source === 'file' ? paths.POLICY_PATH : '启动参数'})`));
    const ok = !proxyErr && (!!credInfo || (st.session && !st.expired));
    console.log('结论: ' + (ok
      ? '可以启动（node MuseAutoApprove/muse-daemon.cjs）' + (!credInfo ? ' —— 当前以会话 cookie 模式运行' : '')
      : '无法启动 —— 请配置密码凭据，或运行 node muse-core/lib/auth.cjs --otp-start --email <邮箱> 登录'));
    process.exit(ok ? 0 : 2);
  }

  /* ---- smoke ---- */
  if (opts.smoke) {
    log({ event: 'smoke_start' });
    try {
      const r = await guardedLogin({ log: m => log({ event: 'login', msg: m }) });
      log({ event: 'smoke_ok', frlAccountId: r.frlAccountId, credentialSource: r.source });
      console.log('SMOKE OK: 登录链路全通（凭据来源: ' + r.source + '）。');
      process.exit(0);
    } catch (e) {
      log({ event: 'smoke_error', error: e.message, code: e.code || null });
      if (e.code === 'NO_CREDENTIALS') { console.error('\n' + e.message + '\n'); process.exit(2); }
      if (e.code === 'LOGIN_BLOCKED') { console.error('LOGIN_BLOCKED:', e.message); process.exit(guard.BLOCK_EXIT); }
      console.error('SMOKE FAIL:', e.message);
      process.exit(1);
    }
  }

  /* ---- pid-guard ---- */
  try {
    const old = parseInt(fs.readFileSync(paths.DAEMON_PID_PATH, 'utf8'), 10);
    if (old && old !== process.pid) {
      try {
        process.kill(old, 0);
        console.error('another muse-daemon is already running: pid ' + old + ' -> exit');
        process.exit(0);
      } catch {}
    }
  } catch {}

  /* ---- 启动体检 ---- */
  try {
    const c = core.resolveCredentials(dirOpts);
    console.log(`凭据就绪（${c.email}，来源: ${c.source}）。`);
  } catch (e) {
    if (e.code !== 'NO_CREDENTIALS') throw e;
    const st = core.sessionStatus(dirOpts);
    if (st.session && !st.expired) {
      console.log(`提示: 未配置密码凭据，但检测到有效会话（${core.daysText(st)}），将以会话模式直接运行。`);
    } else {
      console.error('\n==================== 无法启动 ====================');
      console.error('没有可用的登录凭据，也没有有效会话 cookie。');
      console.error('请任选其一配置后重试：');
      console.error('  [A] 密码环境变量:  MUSE_USER=你的邮箱   MUSE_PASSWORD=你的密码');
      console.error('  [B] 密码文件:      ' + paths.CRED_PATH);
      console.error('  [C] 无密码邮箱 OTP: node muse-core/lib/auth.cjs --otp-start --email 你的邮箱');
      console.error('                     读码后运行: node muse-core/lib/auth.cjs --otp-finish --code-stdin');
      console.error('==================================================\n');
      process.exit(2);
    }
  }

  try { fs.writeFileSync(paths.DAEMON_PID_PATH, String(process.pid), { mode: 0o600 }); } catch {}

  const policyWatcher = new PolicyWatcher(opts, paths.POLICY_PATH);
  const initPolicy = policyWatcher.reloadIfNeeded();
  let activeOpts = { ...opts, ...initPolicy.policy };
  if (initPolicy.error) log({ event: 'policy_reload_error', error: initPolicy.error }, true);

  let initProxy;
  try {
    initProxy = core.resolveProxy(dirOpts);
  } catch (e) {
    log({ event: 'proxy_config_error', error: e.message }, true);
    console.error('代理配置异常:', e.message);
    process.exit(1);
  }
  let initFileProxy = null;
  try { initFileProxy = core.readProxyConfig(dirOpts); } catch {}
  const initFileUrl = initFileProxy && initFileProxy.exists ? initFileProxy.url : null;
  const proxyDiverged = (initProxy.source === 'env' || initProxy.source === 'argument') && initProxy.url !== initFileUrl;

  log({
    event: 'daemon_start',
    mode: opts.mode,
    legacyLoopIgnored: opts.legacyLoopArg,
    decision: activeOpts.decision,
    scope: activeOpts.scope,
    delayMs: activeOpts.delayMs,
    fallbackOnce: activeOpts.fallbackOnce,
    dry: activeOpts.dry,
    paused: activeOpts.paused,
    policySource: initPolicy.source,
    pid: process.pid,
    proxy: initProxy.masked || 'direct',
    proxySource: initProxy.source,
    ...(proxyDiverged ? { proxyWarning: `当前 ${initProxy.source} 代理与共享 ${paths.PROXY_CONFIG_PATH} 不一致，注意与 MuseClient 保持同出口防风控` } : {}),
    dataDir: paths.DATA_DIR,
  });

  if (opts.mode === 'once') {
    const conn = await connectWithHeal();
    log({ event: 'connected', pid: process.pid, vmId: conn.vm.vmId });
    const n = activeOpts.paused ? 0 : await sweep(conn, activeOpts, log);
    log({ event: 'once_done', decided: n, paused: activeOpts.paused });
    conn.close();
    process.exit(0);
  }

  /* ---- 常驻被动事件推送模式 ---- */
  let stopped = false;
  let activeConn = null;
  let activeSub = null;
  let lastTouch = Date.now();
  let lastTrim = Date.now();
  const inFlight = new Set();

  function shutdown(sig) {
    if (stopped) return;
    stopped = true;
    log({ event: String(sig).toLowerCase() });
    if (activeSub) try { activeSub.stop(); } catch {}
    if (activeConn) try { activeConn.close(); } catch {}
    process.exit(0);
  }
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  async function runPushSession(conn, connectedProxyUrl) {
    let latestPendingIds = new Set();
    const shouldSkip = (id) => stopped || activeOpts.paused || !latestPendingIds.has(id);

    const sub = conn.openStream('chat.subscribe', {}, (evt) => {
      const name = evt && (evt.event || evt.type);
      if (name !== 'approvals.snapshot') return;
      const pending = extractPendingApprovals(evt.payload || evt);
      latestPendingIds = new Set(pending.map(p => p.approval_id).filter(Boolean));
      if (pending.length === 0) return;
      if (activeOpts.paused) {
        log({ event: 'paused_skip', count: pending.length, ids: pending.map(p => p.approval_id) }, true);
        return;
      }
      decidePending(conn, pending, activeOpts, log, inFlight, shouldSkip).catch((e) => {
        log({ event: 'push_decide_error', error: e.message }, true);
      });
    }, { ackOnResponseMeta: true });

    activeSub = sub;
    await sub.ack;
    log({ event: 'subscribed_push', vmId: conn.vm.vmId }, true);

    let maintenanceErr = null;
    const tick = setInterval(async () => {
      if (stopped) return;
      if (fs.existsSync(paths.DAEMON_STOP_PATH)) {
        log({ event: 'stop_file' });
        stopped = true;
        sub.stop();
        return;
      }

      // 本地策略热加载（每 2 秒一次本地 stat，不出网）
      const prevPaused = activeOpts.paused;
      const pRes = policyWatcher.reloadIfNeeded();
      if (pRes.error) {
        log({ event: 'policy_reload_error', error: pRes.error }, true);
      } else if (pRes.changed) {
        activeOpts = { ...opts, ...pRes.policy };
        log({
          event: 'policy_reloaded',
          source: pRes.source,
          decision: activeOpts.decision,
          scope: activeOpts.scope,
          delayMs: activeOpts.delayMs,
          fallbackOnce: activeOpts.fallbackOnce,
          dry: activeOpts.dry,
          paused: activeOpts.paused,
        }, true);
        // 从暂停恢复时，立刻补扫一次暂停期间积压的审批单
        if (prevPaused && !activeOpts.paused) {
          sweep(conn, activeOpts, log, inFlight).catch(e => log({ event: 'resume_sweep_error', error: e.message }));
        }
      }

      // 共享代理热检测（<= 2 秒感知 data/proxy.json 变更并自动重连切换出口；损坏时不崩不泄漏）
      try {
        const nextProxy = core.resolveProxy(dirOpts);
        if (nextProxy.url !== connectedProxyUrl) {
          log({
            event: 'proxy_reloaded',
            from: core.maskProxyUrl(connectedProxyUrl) || 'direct',
            to: nextProxy.masked || 'direct',
            source: nextProxy.source,
          }, true);
          sub.stop();
          return;
        }
      } catch (e) {
        log({ event: 'proxy_reload_error', error: e.message }, true);
      }

      if (Date.now() - lastTrim > LOG_TRIM_MS) {
        lastTrim = Date.now();
        trimLog(paths.DAEMON_LOG_PATH);
        trimLog(paths.AUTO_APPROVE_LOG_PATH);
        trimLog(paths.CONSOLE_LOG_PATH);
      }

      // 每 5 分钟滚动续期会话 + 轻量 ping 探测连接存活
      if (Date.now() - lastTouch > TOUCH_MS) {
        lastTouch = Date.now();
        try {
          await core.mintToken(dirOpts);
          await conn.call('connection.ping', {}, { timeoutMs: 10000 });
          log({ event: 'session_touch_ok' });
        } catch (e) {
          log({ event: 'session_touch_error', error: e.message });
          if (needsLogin(e)) {
            try {
              const r = await guardedLogin({ log: m => log({ event: 'login', msg: m }) });
              log({ event: 'auto_login_ok', frlAccountId: r.frlAccountId, credentialSource: r.source });
            } catch (e2) {
              log({ event: 'auto_login_error', error: e2.message, code: e2.code || null });
              if (e2.code === 'NO_CREDENTIALS') { maintenanceErr = e2; sub.stop(); return; }
              blockedExit(e2);
            }
          }
          // ping 或续期异常时主动重建连接与订阅流
          maintenanceErr = maintenanceErr || e;
          sub.stop();
        }
      }
    }, LOCAL_TICK_MS);

    try {
      await sub.done;
    } finally {
      clearInterval(tick);
      activeSub = null;
    }
    if (maintenanceErr) throw maintenanceErr;
  }

  let firstConnect = true;
  while (!stopped) {
    if (fs.existsSync(paths.DAEMON_STOP_PATH)) { log({ event: 'stop_file' }); break; }
    try {
      const targetProxy = core.resolveProxy(dirOpts);
      const conn = await connectWithHeal();
      activeConn = conn;
      lastTouch = Date.now();
      log({ event: firstConnect ? 'connected' : 'reconnected', pid: process.pid, vmId: conn.vm.vmId, proxy: targetProxy.masked || 'direct' });
      firstConnect = false;
      await runPushSession(conn, targetProxy.url);
    } catch (e) {
      if (e && e.code === 'NO_CREDENTIALS') throw e;
      blockedExit(e);
      if (!stopped) log({ event: 'stream_reconnect', error: e.message });
    } finally {
      if (activeConn) {
        try { activeConn.close(); } catch {}
        activeConn = null;
      }
    }
    if (!stopped) await new Promise(r => setTimeout(r, 2500));
  }

  process.exit(0);
})().catch(e => {
  if (e && e.code === 'NO_CREDENTIALS') { console.error('\n' + e.message + '\n'); process.exit(2); }
  if (e && e.code === 'LOGIN_BLOCKED') { console.error('LOGIN_BLOCKED:', e.message); process.exit(core.BLOCK_EXIT); }
  console.error('DAEMON FATAL:', (e && e.message) || e);
  process.exit(1);
});
