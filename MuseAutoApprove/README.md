# MuseAutoApprove（muse.ai 外联审批全自动批准器 v2）

> 基于公共底座 [`../muse-core/`](../muse-core/) 构建，纯 Node.js 无浏览器直连 `hatch` 网关加密 RPC，采用**被动事件推送驱动**（订阅 `approvals.snapshot`，**< 1 秒响应、零高频轮询**），自动批复外联审批卡片，并自动跳过需要人工录入账号密码的**安全存储凭据捕获卡片**。
> 可**仅配 `muse-core/` 单独部署**，也可与 `MuseClient/` **联合部署并共享同一份 `data/cookies.json` 与 `data/proxy.json`**（确保同账号双端统一出口防风控）。

## 安装与自测

依赖统一安装在 `muse-core/`：

```bash
cd muse-core && npm install --no-audit --no-fund
npm --prefix muse-core test
npm --prefix MuseAutoApprove test
```

## 两种登录方式

### 方式 1：无密码邮箱 OTP 验证码（推荐）
```bash
node muse-core/lib/auth.cjs --otp-start --email you@example.com
printf '%s' '<6位验证码>' | node muse-core/lib/auth.cjs --otp-finish --code-stdin
```

### 方式 2：邮箱 + 密码
1. 环境变量：`MUSE_USER=you@example.com MUSE_PASSWORD=your-password`
2. 或文件：`data/credentials.json`（参考仓库根目录 `data/credentials.json.example`，权限 `600`）
3. 测试：`node MuseAutoApprove/muse-daemon.cjs --smoke`

## 运行与热切换策略

```bash
node MuseAutoApprove/muse-daemon.cjs --check       # 本地体检（不出网）
node MuseAutoApprove/muse-daemon.cjs --once --dry  # 连接网关、只看不批演练
node MuseAutoApprove/muse-daemon.cjs               # 常驻守护（被动事件推送 + 默认延时 1000ms + allow_always + fallback-once）

# 自定义审批延时（毫秒，0 为收到推送立即批复，默认 1000ms 给人工观察/撤回留窗口）
node MuseAutoApprove/muse-daemon.cjs --delay 2000

# 保守模式（单张审批单放行，不写永久规则）
node MuseAutoApprove/muse-daemon.cjs --decision allow_once

# 运行时热切换策略（<=2 秒生效，不断连、不中断 5 分钟会话续期）
node MuseAutoApprove/lib/policy.cjs show
node MuseAutoApprove/lib/policy.cjs set --decision allow_once
node MuseAutoApprove/lib/policy.cjs set --delay 2000            # 热切换审批延时（毫秒，0~60000）
node MuseAutoApprove/lib/policy.cjs set --paused
node MuseAutoApprove/lib/policy.cjs set --resume --always
# 统一设置/查看/清除账号共享网络代理（<=2秒自动重连切换，与 MuseClient 共享 data/proxy.json）
node muse-core/lib/proxy.cjs set http://127.0.0.1:7890
node muse-core/lib/proxy.cjs get
node muse-core/lib/proxy.cjs clear
# 也可单次覆盖：node MuseAutoApprove/muse-daemon.cjs --proxy http://127.0.0.1:7890 或 --no-proxy

# 停止、恢复与重置
node MuseAutoApprove/lib/policy.cjs clear
```

## 目录结构

```text
muse-core/                  # 公共底座（认证、熔断、代理、Noise XX、多路复用 RPC、共享路径）
MuseAutoApprove/
├── muse-daemon.cjs         # 常驻守护进程（5 分钟会话续期 + 事件推送审批 + 延时控制 + 策略热切 + 自愈）
├── lib/
│   ├── approver.cjs        # 审批扫单与决策（自动跳过安全存储凭据捕获卡片）
│   └── policy.cjs          # 运行时策略热加载与 CLI（data/policy.json）
└── test/
    └── auto-approve.test.cjs
data/                       # 共享持久化数据（700 目录；敏感文件 600；支持 MUSE_DATA_DIR / --data-dir 隔离）
log/                        # 运行日志（daemon-log.ndjson / auto-approve-log.ndjson）
```

## 停止与维护

* 优雅停止：`touch data/muse-daemon.stop`（<= 2 秒退出）
* 旧参数兼容：旧版 `--loop <ms>` 启动参数仍可传入（会被静默忽略，统一走被动事件推送）
* 解除登录熔断：`rm -f data/LOGIN_BLOCKED data/login-attempts.json`
* 升级与日常更新（含从旧版 v1 迁移与 `--loop` 兼容说明）：见 [`../update.md`](../update.md)
