---
name: muse-client
description: "无浏览器操控 muse.ai（MuseClient）：通过官方 Noise-XX 加密 RPC 完成主聊/旁聊对话、新建与重命名旁聊、权限与直接网络协议设置、浏览器权限、安全存储（Vault）及对话内凭据卡片响应、连接器 OAuth 链接获取、消息通道、数据控制与设备管理。支持与 MuseAutoApprove 独立或联合部署共享会话。触发词：MuseClient、无浏览器聊 Muse、Muse 设置接口、安全存储卡片。"
version: 1.0.0
license: MIT
---

# MuseClient（muse.ai 无浏览器主控客户端）操作手册

## 一、执行原则：先对话让 AI 自理，无权限再走接口（Chat-First, API-Fallback）

主控 AI 操控目标 Muse 账号执行配置或变更时，**不要一上来就硬调底层设置接口**，统一遵循两段式原则：

1. **优先对话自理**：先通过 `chat send` / `chat new` 让目标 Muse AI 自己在沙盒内尝试完成（例如改文件、改人设/记忆、装依赖、配定时任务，以及平台后续可能新开放给 AI 自理的设置项）；
2. **无权限再走接口**：当目标 Muse AI 明确回复**没有权限 / 受沙盒外策略控制**（或属于确定需宿主侧操作的场景，如聊天会话管理本身、查额度、响应安全存储卡片、改宿主安全开关）时，再调用 `MuseClient` 对应官方接口兜底完成。

### 实测参考对照（基于 `muse.ai` 真实沙盒测试，随平台迭代以实测为准）

| 操作类别 | 推荐顺序 | 当前实测情况 |
| --- | --- | --- |
| **工作区文件、人设/记忆（`SOUL.md`/`MEMORY.md`）、导入记忆、用户定时任务（cron）、工作区依赖与脚本** | **直接对话让 Muse AI 自理** | 沙盒内原生可完成，无需专用接口 |
| **权限与直接网络协议、浏览器权限、安全存储（Vault）、连接器 OAuth、数据控制、已配对设备** | **优先问/试 AI；确认无权限后走 `MuseClient` 接口** | 当前受沙盒外 `sentinel` / `authd` / 宿主策略限制，Muse AI 无权直接修改（其中“断开部分连接器/解绑设备”等偶有工具可协助，但需确认） |
| **主聊/旁聊调度本身、免费/额外额度查询（`quota`）、安全存储卡片响应（`vault fulfill-card`）** | **直接走 `MuseClient` 接口** | 属于外部客户端交互控制面 |

---

## 二、安装与部署方式（独立 / 联合 / 多账号隔离）

仓库采用 3 目录解耦架构：`muse-core/`（公共底座） + `MuseAutoApprove/`（仅自动审批） + `MuseClient/`（仅聊天与设置）。

* **仅部署 `MuseClient`**：只需保留 `muse-core/` + `MuseClient/` 两个目录；
* **与 `MuseAutoApprove` 同时部署**：三个目录放同一父目录下，**自动共享同一份 `data/cookies.json` 登录会话与 `data/proxy.json` 网络代理**（登录一次、配一次代理，两边走同一网络出口防风控，自动审批每 5 分钟顺带续期，双方永不掉线）；
* **主控同时管理多个 Muse 账号**：给每条命令传 `--data-dir /path/to/acct-<名称>`（或设 `MUSE_DATA_DIR`）即可彻底隔离各自的 `cookies.json`、`proxy.json` 与 `muse-config.json`。

### 从零安装依赖与离线自测

```bash
# 1) 确认 Node >= 20.18（缺失或过低时安装到 $HOME/.local，Linux 沙盒示例）
command -v node && node -v || echo "no node"

# 2) 按优先级自动探测已有安装目录（避免与已有 MuseAutoApprove 拆成两套目录和两份会话）
normalize_repo_root() {
  local d="$1"
  [ -d "$d" ] || return 1
  d="$(cd "$d" && pwd)"
  if [ "$(basename "$d")" = "MuseAutoApprove" ] && [ -f "$d/muse-daemon.cjs" ]; then
    d="$(dirname "$d")"
  fi
  printf '%s\n' "$d"
}

has_muse_markers() {
  local d="$1"
  [ -f "$d/muse-core/package.json" ] || [ -f "$d/MuseAutoApprove/muse-daemon.cjs" ] || [ -f "$d/MuseClient/muse-cli.cjs" ]
}

discover_muse_repos() {
  local out="" f svc_wd
  if [ -n "${MUSE_REPO:-}" ] && [ -d "$MUSE_REPO" ]; then
    normalize_repo_root "$MUSE_REPO"; return 0
  fi
  if has_muse_markers "."; then
    pwd; return 0
  fi
  while IFS= read -r f; do
    [ -n "$f" ] && out+="$(normalize_repo_root "$(dirname "$f")")"$'\n'
  done < <(ps -eo args= 2>/dev/null | sed -n 's/.*[[:space:]]\([^[:space:]]*muse-daemon\.cjs\).*/\1/p')
  if [ -f /etc/systemd/system/muse-auto-approve.service ]; then
    svc_wd="$(sed -n 's/^WorkingDirectory=//p' /etc/systemd/system/muse-auto-approve.service | head -n1)"
    [ -n "$svc_wd" ] && [ -d "$svc_wd" ] && out+="$(normalize_repo_root "$svc_wd")"$'\n'
  fi
  if has_muse_markers "$HOME/workspace/muse-team-kit"; then
    out+="$(normalize_repo_root "$HOME/workspace/muse-team-kit")"$'\n'
  fi
  while IFS= read -r f; do
    [ -n "$f" ] && out+="$(normalize_repo_root "$(dirname "$(dirname "$f")")")"$'\n'
  done < <(find "$HOME" -maxdepth 4 \( -name node_modules -o -name .git \) -prune -o \( -path '*/muse-core/package.json' -o -path '*/MuseAutoApprove/muse-daemon.cjs' -o -path '*/MuseClient/muse-cli.cjs' \) -print 2>/dev/null)
  printf '%s' "$out" | awk 'NF && !seen[$0]++'
}

FOUND_REPOS="$(discover_muse_repos)"
COUNT="$(printf '%s\n' "$FOUND_REPOS" | grep -c . || true)"

if [ "$COUNT" -gt 1 ]; then
  echo "FOUND_MULTIPLE_REPOS:"
  printf '%s\n' "$FOUND_REPOS"
  echo "请向用户确认要安装/复用到哪一个目录，或另行独立部署并通过 MUSE_DATA_DIR 共享 data/。"
  exit 1
elif [ "$COUNT" -eq 1 ]; then
  REPO="$FOUND_REPOS"
  echo "REUSE_REPO=$REPO"
  if [ -d "$REPO/.git" ]; then
    git -C "$REPO" pull --ff-only
  elif [ ! -f "$REPO/MuseClient/muse-cli.cjs" ]; then
    echo "NOTE: $REPO 为非 git 独立目录且缺少 MuseClient，可将其补入该目录，或单独部署并设 MUSE_DATA_DIR=$REPO/data 共享会话。"
    exit 1
  fi
else
  mkdir -p "$HOME/workspace"
  git clone https://github.com/he1pu/muse-team-kit.git "$HOME/workspace/muse-team-kit"
  REPO="$HOME/workspace/muse-team-kit"
fi

# 3) 安装 muse-core 公共依赖并运行离线自测
cd "$REPO"
mkdir -p data && chmod 700 data
npm --prefix muse-core install --no-audit --no-fund
npm --prefix muse-core test
npm --prefix MuseClient test
```

---

## 三、账号登录与休眠自动唤醒

* **复用会话**：若同目录已部署 `MuseAutoApprove` 并登录，先跑 `node MuseClient/muse-cli.cjs auth status`，若 `session: true` 且 `expired !== true`，直接可用。
* **无密码邮箱 OTP 登录（推荐）**：
  ```bash
  node MuseClient/muse-cli.cjs auth otp-start --email "<邮箱>"
  # 经用户允许读邮箱或由用户提供 6 位验证码后：
  printf '%s' "<6位验证码>" | node MuseClient/muse-cli.cjs auth otp-finish --code-stdin
  ```
* **休眠 VM 自动唤醒**：`muse-core` 连接 WebSocket 时若遇 `502/503`（VM 休眠），会自动调用官方 `POST /api/hatch/vm/wake` 唤醒并等待就绪，无需人工打开网页。

### 安装验收完成后对用户说（自动汇报当前状态与可调项）

安装或登录完成后，跑一次 `node MuseClient/muse-cli.cjs auth status` 和 `node MuseClient/muse-cli.cjs quota` 确认可用，然后**主动**用简洁的大白话向用户汇报当前配置和可改选项：

> ▶️ Muse 轻量控制客户端已就绪，下面是你当前的配置清单：
> - **账号与额度**：当前已登录 `<邮箱>`（`<与自动审批共用一套登录 / 独立登录>`），剩余额度 `<免费与额外额度概览>`。
> - **网络与代理**：当前出口是 `<直连 / 经代理 http://...>`（已与同目录下的自动审批共享同一出口，防止同账号不同 IP 触发风控）。
> - **对话与改设置习惯**：默认能通过对话让 AI 自己改的（例如浏览器/文件权限等）先走对话，AI 改不了的再直接走快捷接口。
> - **与自动审批协同**：如果后台开着自动审批，发对话遇到审批单时可选择交给后台自动放行，或由本次命令直接处理，互不抢单。
> - **可调配置**：支持切换代理/直连（`proxy set` / `proxy clear`）、指定多账号数据目录、调整对话超时时间，以及临时开启/关闭工具审批方式。
>
> 💡 **怎么调整？** 之后不管是聊天、查额度、改权限、切换账号还是调整这些设置，**直接用自然语言告诉我就行，我会帮你操作好。**

---

## 四、主控 AI 常用操作指令

所有 CLI 命令默认输出紧凑 JSON，方便程序直接解析。

### 1. 聊天（主聊固定不可新建/删除；旁聊按需新建与管理）

```bash
# 查看所有会话（返回 main 主聊 + sides 旁聊列表）
node MuseClient/muse-cli.cjs chat list

# 在主聊发消息并等待完整回复
node MuseClient/muse-cli.cjs chat send --session main --message "请检查当前工作区目录"

# 新建旁聊（自动生成 UUID + 发首条消息 + 可选重命名）
node MuseClient/muse-cli.cjs chat new --title "后端排查" --message "请只回复 OK"

# 重命名已有旁聊 / 在指定旁聊继续对话 / 读历史
node MuseClient/muse-cli.cjs chat rename <session_id> --title "后端排查-已完成"
node MuseClient/muse-cli.cjs chat send --session <session_id> --message "请继续下一步"
node MuseClient/muse-cli.cjs chat history --session <session_id> --limit 10

# 中止正在跑的轮次 / 删除旁聊（必须 --confirm；主聊禁止删除）
node MuseClient/muse-cli.cjs chat cancel --session <session_id>
node MuseClient/muse-cli.cjs chat delete <session_id> --confirm
```

### 2. 对话触发权限审批 / 安全存储卡片时的协同规范

* **已安装 `MuseAutoApprove` 时（默认推荐）**：直接用默认 `chat send` / `chat new` 即可！客户端默认以 **`observe`（只观测不抢单）** 模式等待 `MuseAutoApprove` 自动放行，绝不会互相抢单报错。
* **未装 `MuseAutoApprove` 且需临时自动放行**：显式加 `--approve allow_once`（或 `--approve allow_always --scope destination_domain`），或单独用 `approval list` / `approval decide <id> allow_once`。
* **触发安全存储（Vault）凭据卡片时**：
  1. `MuseAutoApprove` 会自动跳过此类卡片，不会误批；
  2. `chat send` / `chat new` 会立即返回 `status: "credential_card_required"` 及 `pending_credential_cards`（含 `approval_id`）；
  3. 取得账号密码后，一条命令完成官方 3 步闭环（写安全存储 → 带 `credential_id` 批卡 → 回执 `widgets.credential_capture_completed`）：
     ```bash
     printf '%s' "<密码>" | node MuseClient/muse-cli.cjs vault fulfill-card \
       --approval-id <approval_id> --url "https://target.example.com/login" \
       --username "<账号>" --password-stdin --label "目标站点"
     ```
     *(若安全存储里已有对应条目，也可直接传 `--credential-id <id>` 免重复创建。)*

### 3. 设置项操作（权限 / 浏览器 / 安全存储 / 连接器 / 通道 / 数据控制 / 设备）

```bash
# 权限：查询 + 开关直接网络协议（ssh/email_smtp/email_mailbox/databases/ftp/dns_external/other_tcp/other_udp/all）
node MuseClient/muse-cli.cjs permissions get
node MuseClient/muse-cli.cjs permissions set-protocol all ask
node MuseClient/muse-cli.cjs permissions set-default network auto_allow

# 浏览器权限（自动拦截非法枚举如 page.upload=allow）
node MuseClient/muse-cli.cjs browser get
node MuseClient/muse-cli.cjs browser set cross_device.control=allow page.goto=allow page.credential_fill=allow page.download=allow
node MuseClient/muse-cli.cjs browser clear-cookies --confirm

# 安全存储管理
node MuseClient/muse-cli.cjs vault list
node MuseClient/muse-cli.cjs vault detail <id>
printf '%s' "<密码>" | node MuseClient/muse-cli.cjs vault add --url "https://..." --username "user" --password-stdin
node MuseClient/muse-cli.cjs vault permission <id> allow_for_origin
node MuseClient/muse-cli.cjs vault delete <id> --confirm

# 连接器（外部 OAuth 自动返回 status:"oauth_required" 与授权 URL，转交用户点开即可）
node MuseClient/muse-cli.cjs connectors list --state connected
node MuseClient/muse-cli.cjs connectors list --search gmail
node MuseClient/muse-cli.cjs connectors connect gmail
node MuseClient/muse-cli.cjs connectors disconnect <id> --confirm

# 额度查询（免费版周限额 + 额外使用额度，无需 WebSocket，毫秒级返回）
node MuseClient/muse-cli.cjs quota
node MuseClient/muse-cli.cjs quota --raw

# 网络代理设置（写入共享 data/proxy.json，与 MuseAutoApprove 自动同步同一出口）
node MuseClient/muse-cli.cjs proxy get
node MuseClient/muse-cli.cjs proxy set http://127.0.0.1:7890
node MuseClient/muse-cli.cjs proxy clear
# 也可单次临时覆盖：任意命令附加 --proxy http://127.0.0.1:7890 或 --no-proxy

# 消息通道 / 数据控制 / 设备
node MuseClient/muse-cli.cjs channels status
node MuseClient/muse-cli.cjs data training-get
node MuseClient/muse-cli.cjs data training-set off
node MuseClient/muse-cli.cjs data export --out /tmp/muse-export.zip
node MuseClient/muse-cli.cjs devices list
node MuseClient/muse-cli.cjs devices rename <node_id> --name "办公 Mac"
node MuseClient/muse-cli.cjs devices unpair <node_id> --confirm
```

---

## 五、安全红线

1. **高危操作强制 `--confirm`**：删除聊天、删除安全存储凭据、清除云浏览器 Cookie、重置权限、断开连接器、解绑通道/设备均须显式 `--confirm` 且须先经用户确认；
2. **密码/验证码走标准输入**：传递密码与 6 位 OTP 时优先用 `--password-stdin` / `--code-stdin`，避免敏感信息残留在命令行历史或日志中；
3. **重置 Muse VM 不开放**：防止自动化误触发导致整个沙盒环境清空，确实需要重置时请由用户在网页端「设置 → 数据控制 → 重置 Muse」手动确认；
4. **本人授权与网络/凭据卫生**：仅用于本人授权的 Muse 账号与可信主控环境；同一账号同时使用 `MuseAutoApprove` 时请通过 `data/proxy.json` 保持同一网络出口，并严禁对外分享或提交 `data/` 目录。

---

## 六、日常运维：改参数、状态排障、更新与卸载

### 1. 修改常用运行参数（单次或环境变量生效，无需重启）
* **切换账号 / 多账号隔离**：命令行加 `--data-dir /path/to/acct-b`，或设置环境变量 `MUSE_DATA_DIR`。
* **统一或切换网络代理（推荐共享防风控）**：
  * `node MuseClient/muse-cli.cjs proxy set http://127.0.0.1:7890`（写入共享 `data/proxy.json`，与同一 `data/` 下的 `MuseAutoApprove` 自动保持同一出口，运行中的守护进程 ≤ 2 秒自动重连切换）；切回直连用 `proxy clear`。
  * 单次临时覆盖可加命令行参数 `--proxy <url>` / `--no-proxy`（支持 `http://` 与 `https://`），或环境变量 `MUSE_PROXY`（优先级：命令行 > `MUSE_PROXY` > `data/proxy.json` > 直连）。
* **调整对话超时 / 历史条数 / 显式临时审批**：`--timeout <ms>`、`--limit <n>`、`--approve allow_once`。
* **强制指定 VM**：设置 `MUSE_VM_ID=<vm_id>`（或 `--vm-id <vm_id>`）。

### 2. 状态查验与排障（无常驻后台日志）
> `MuseClient` 为按次执行的短命令工具，**不写后台常驻日志文件**，每次执行直接向 stdout 输出结构化 JSON（失败时向 stderr 输出 `{"ok":false,"error":"..."}`）。若用户要求「查状态 / 查日志 / 排障」，按以下顺序检查：

```bash
# 1) 检查本地会话状态（不出网）
node MuseClient/muse-cli.cjs auth status

# 2) 检查是否触发登录熔断标记（若存在，人工核查后删掉）
ls -la data/LOGIN_BLOCKED data/login-attempts.json 2>/dev/null || true

# 3) 检查远端 VM 健康状态与唤醒能力
node MuseClient/muse-cli.cjs vm health

# 4) 检查额度与外联审批挂起情况
node MuseClient/muse-cli.cjs quota
node MuseClient/muse-cli.cjs approval list
```

*(若本机同时部署了 `MuseAutoApprove`，自动审批日志在 `log/daemon-log.ndjson` 与 `log/auto-approve-log.ndjson`。)*

### 3. 日常更新（保留现有会话与配置）

直接按仓库根目录 [`update.md`](./update.md) 执行（会先纯只读比对远端，已是最新直接退出），或手动先只读检查再更新：

```bash
cd "$REPO"
# 先只读检查远端是否有新提交（无输出则已是最新，无需后续拉取与重启）
git fetch --quiet && git log --oneline HEAD..@{u}

git pull --ff-only
npm --prefix muse-core install --no-audit --no-fund
npm --prefix muse-core test
npm --prefix MuseClient test
# 若同目录运行着 MuseAutoApprove，同步复测并重启自动审批服务
```

### 4. 卸载（先确认是「只卸 `MuseClient`」还是「彻底卸载整套」）
* **仅卸载 `MuseClient`（同目录还要继续用 `MuseAutoApprove`）**：只删除 `MuseClient/` 目录与 `muse-client.md`，**保留 `muse-core/`、`MuseAutoApprove/`、`data/` 与 `log/`**。
* **独立部署彻底卸载（需用户确认）**：若本机未运行 `MuseAutoApprove`，可直接删除整个部署目录（含 `muse-core/`、`MuseClient/`、`data/`）；若需保留登录 Cookie 备以后用，删除前先备份 `data/cookies.json`。
