# muse.ai 全自动审批（Auto-Approve）

> muse.ai HITL（human-in-the-loop）外联审批的**全自动批准器** —— 纯 Node.js 复刻，无需浏览器。
> 支持**邮箱 + 密码自动登录**与**无密码邮箱 OTP 验证码登录（可经用户允许后通过邮箱连接器或浏览器读邮箱取码，也可人工提供）**；会话每 5 分钟滚动续期（30 天内跑过一次即永续）。

## 两种登录方式

### 方式 1：邮箱 + 密码（原有方式）
1. 环境变量：`MUSE_USER=you@example.com MUSE_PASSWORD=your-password`
2. 或文件：`data/credentials.json`（参考 `data/credentials.json.example`，权限 `600`）
3. 测试：`node muse-daemon.cjs --smoke`

### 方式 2：无密码邮箱 OTP 验证码（支持邮箱连接器 / 浏览器读信 / 人工提供）
1. 触发发码（暂存 `csrf_token` 与 Cookie 到 `data/otp-state.json`，权限 `600`）：
   ```bash
   node work/login-lib.cjs --otp-start --email you@example.com
   ```
2. **人工看邮件，或由 AI 经你明确允许后通过邮箱连接器 / 浏览器登录邮箱读取最新验证码邮件**。
3. 提交验证码完成登录（写入 `data/cookies.json`，权限 `600`）：
   ```bash
   printf '%s' '<6位验证码>' | node work/login-lib.cjs --otp-finish --code-stdin
   # 若提示 account_selection_required，按提示加上 --account-id <id> 再跑一次：
   # node work/login-lib.cjs --otp-finish --account-id <id>
   ```

## 安装与运行

```bash
npm install
npm test                          # 安装后离线自测（不出网、不发邮件、不碰 data/）
node muse-daemon.cjs --check       # 本地体检（不出网）
node muse-daemon.cjs --once --dry  # 连接网关、只看不批演练
node muse-daemon.cjs               # 常驻守护（默认 10s 轮询 + allow_always + fallback-once）
```

保守模式（每次只批一次，不写入平台永久规则）：

```bash
node muse-daemon.cjs --loop 10000 --decision allow_once
```

## 运行时热切换策略（无需重启，<=10 秒生效）

守护进程每轮巡检会自动监听 `data/policy.json`，修改后不断连、不中断 5 分钟会话续期，下一轮即生效（仅允许 `allow_once` / `allow_session` / `allow_always`，拒绝 `deny_always`）：

```bash
node work/policy.cjs show                        # 查看当前运行时策略
node work/policy.cjs set --decision allow_once   # 热切回保守模式（仅批本次）
node work/policy.cjs set --paused                # 暂停自动审批（仍保持连接与会话续期）
node work/policy.cjs set --resume --always       # 恢复并热切为永久允许
node work/policy.cjs clear                       # 清除策略文件，恢复启动参数默认策略
```

## 目录结构

```
muse-daemon.cjs          # 入口：一体守护进程（审批 + 会话续期 + 日志裁剪 + 自愈）
package.json
work/
├── login-lib.cjs        # 登录库（密码登录 + 两段式 --otp-start / --otp-finish）
├── login-guard.cjs      # 自动登录熔断（防循环发验证码进风控）
├── muse-rpc.cjs         # Noise-WebSocket RPC 客户端 / CLI
├── muse-noise.cjs       # Noise XX 协议 + 帧编解码
├── proxy.cjs            # 统一网络层（直连 / MUSE_PROXY）
├── policy.cjs           # 运行时策略校验、热加载与 CLI 切换（data/policy.json）
├── self-test.cjs        # 安装后本地自测脚本（npm test）
├── auto-approve.cjs     # 独立自动批准器
└── paths.cjs            # 目录与文件路径定义
data/                    # 持久化数据（700 目录；敏感文件 600；不提交版本库）
log/                     # 运行日志（daemon-log.ndjson / auto-approve-log.ndjson）
```

## 停止与维护

* 优雅停止：`touch data/muse-daemon.stop`（10 秒内退出）
* 查看审批列表：`node work/muse-rpc.cjs list`
* 解除登录熔断：`rm data/LOGIN_BLOCKED data/login-attempts.json`
