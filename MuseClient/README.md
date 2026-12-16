# MuseClient（muse.ai 无浏览器聊天与设置客户端）

> 基于公共底座 [`../muse-core/`](../muse-core/) 构建，走 `muse.ai` 官方 Noise-XX 加密 WebSocket RPC 与站内 REST/tRPC 接口，彻底替代笨重的浏览器操作。
> 可**仅配 `muse-core/` 单独部署**，也可与 `MuseAutoApprove/` **联合部署并共享同一份 `data/cookies.json` 登录会话与 `data/proxy.json` 网络代理**（防止同一账号双端网络出口不同引发风控）。

## 安装与自测

依赖统一安装在 `muse-core/`（无需在 `MuseClient/` 重复安装）：

```bash
cd muse-core && npm install --no-audit --no-fund
npm --prefix muse-core test
npm --prefix MuseClient test
```

## 登录（复用共享会话）

若本机已跑 `MuseAutoApprove`，直接复用共享 `data/cookies.json`，无需重复登录；否则二选一：

```bash
# 方式 1：无密码邮箱 OTP 验证码（推荐）
node MuseClient/muse-cli.cjs auth otp-start --email you@example.com
printf '%s' '<6位验证码>' | node MuseClient/muse-cli.cjs auth otp-finish --code-stdin

# 方式 2：邮箱 + 密码（读取 MUSE_USER/MUSE_PASSWORD 或 data/credentials.json）
node MuseClient/muse-cli.cjs auth login
```

多账号隔离时给任意命令加上 `--data-dir /path/to/account-b`（或设置环境变量 `MUSE_DATA_DIR`）。
配置统一网络代理（与同目录 `MuseAutoApprove` 共享出口）可使用 `proxy set http://127.0.0.1:7890`（或单次传 `--proxy <url>` / `--no-proxy` / `MUSE_PROXY`）。

## 常用命令速查（全部输出紧凑 JSON）

```bash
# 认证、代理、额度与 VM
node MuseClient/muse-cli.cjs auth status
node MuseClient/muse-cli.cjs proxy get
node MuseClient/muse-cli.cjs proxy set http://127.0.0.1:7890   # 写入共享 data/proxy.json，与自动审批统一出口
node MuseClient/muse-cli.cjs proxy clear                        # 清除共享代理，恢复直连
node MuseClient/muse-cli.cjs quota                 # 查询免费额度（周限额/重置时间）与额外使用额度余量
node MuseClient/muse-cli.cjs invite status         # 查询当前账号邀请码与剩余可用次数
node MuseClient/muse-cli.cjs vm health
node MuseClient/muse-cli.cjs vm wake
node MuseClient/muse-cli.cjs vm model

# 聊天（主聊固定不可新建/删除；旁聊支持新建、重命名、续聊、归档、置顶、删除）
node MuseClient/muse-cli.cjs chat list
node MuseClient/muse-cli.cjs chat main
node MuseClient/muse-cli.cjs chat history --session main --limit 10
node MuseClient/muse-cli.cjs chat new --title "任务A" --message "你好"
node MuseClient/muse-cli.cjs chat send --session <session_id> --message "继续下一步"
node MuseClient/muse-cli.cjs chat rename <session_id> --title "新标题"
node MuseClient/muse-cli.cjs chat delete <session_id> --confirm

# 权限设置（连接器/网页默认询问策略 + 8 项直接网络协议）
node MuseClient/muse-cli.cjs permissions get
node MuseClient/muse-cli.cjs permissions set-default network auto_allow
node MuseClient/muse-cli.cjs permissions set-protocol ssh ask
node MuseClient/muse-cli.cjs permissions set-protocol all ask
node MuseClient/muse-cli.cjs permissions reset --confirm

# 浏览器设置（page.upload 仅支持 ask/deny，内置自动校验）
node MuseClient/muse-cli.cjs browser get
node MuseClient/muse-cli.cjs browser set page.goto=allow page.download=allow page.credential_fill=allow
node MuseClient/muse-cli.cjs browser reset --confirm
node MuseClient/muse-cli.cjs browser clear-cookies --confirm

# 安全存储（Vault）与对话内安全存储卡片闭环
node MuseClient/muse-cli.cjs vault list
node MuseClient/muse-cli.cjs vault detail <id>
printf '%s' '<密码>' | node MuseClient/muse-cli.cjs vault add --url https://example.com --username alice --password-stdin --label "测试号"
node MuseClient/muse-cli.cjs vault permission <id> allow_for_origin
node MuseClient/muse-cli.cjs vault delete <id> --confirm
# 对话触发安全存储卡片时，一步完成「写入凭据 -> 带 credential_id 批准 -> 回执卡片完成」：
printf '%s' '<密码>' | node MuseClient/muse-cli.cjs vault fulfill-card --approval-id <aid> --url https://example.com --username alice --password-stdin

# 连接器 / 消息通道 / 数据控制 / 设备
node MuseClient/muse-cli.cjs connectors list --state connected
node MuseClient/muse-cli.cjs connectors list --search gmail
node MuseClient/muse-cli.cjs connectors connect gmail          # 需外部授权时返回 oauth_required + 授权 URL
node MuseClient/muse-cli.cjs connectors disconnect <id> --confirm
node MuseClient/muse-cli.cjs channels status
node MuseClient/muse-cli.cjs data training-get
node MuseClient/muse-cli.cjs data training-set off
node MuseClient/muse-cli.cjs data export --out ./muse-export.zip
node MuseClient/muse-cli.cjs devices list
node MuseClient/muse-cli.cjs devices rename <node_id> --name "我的电脑"
node MuseClient/muse-cli.cjs devices unpair <node_id> --confirm
```

## 与 `MuseAutoApprove` 并行时的审批协作

- `chat send` / `chat new` **默认只观测并等待外部自动审批放行**，绝不与 `MuseAutoApprove` 抢单报错；
- 仅在未装自动审批且你明确需要即时放行时，才可显式附加 `--approve allow_once`（或用 `approval list` / `approval decide` 手动处理）；
- 遇到**安全存储凭据捕获卡片**时，`MuseAutoApprove` 会自动跳过，`MuseClient` 会立即返回 `status: "credential_card_required"` 与 `pending_credential_cards`，由主控按需调用 `vault fulfill-card` 完成闭环。

## 目录结构

```text
MuseClient/
├── muse-cli.cjs            # 统一 CLI 入口
├── index.cjs               # Node.js 编程 SDK 入口
├── lib/
│   ├── chat.cjs            # 主聊/旁聊、新建、重命名、流式等待、删除护栏
│   ├── approvals.cjs       # 审批查询与按需决策
│   ├── permissions.cjs     # 默认策略与 8 项直接网络协议
│   ├── browser.cjs         # 浏览器权限与清除云浏览器 Cookie
│   ├── vault.cjs           # 安全存储 CRUD 与对话内凭据卡片 3 步闭环
│   ├── connectors.cjs      # 连接器查询、权限与 OAuth 链接归一化
│   ├── channels.cjs        # 消息通道状态与绑定/解绑
│   ├── data-controls.cjs   # AI 训练开关与 ZIP 导出（刻意不开放重置 VM）
│   ├── devices.cjs         # 设备列表、重命名与解绑
│   ├── quota.cjs           # 免费额度与额外使用额度查询
│   └── invite.cjs          # 邀请码状态查询与推荐码兑换
└── test/
    └── client.test.cjs     # 离线单元测试
```
