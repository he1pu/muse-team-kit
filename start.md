---
name: muse-team-kit-start
description: "muse-team-kit 统一总控入口：先运行纯只读环境、已装模块、远端版本与运行态盘点（不执行仓库代码、不改文件、不停进程），再向用户输出当前状态卡与下一步行动菜单（安装/增装、升级更新、查看配置、修改配置、启停切换、登录/解熔断、体检排障、快捷操作、卸载），兼容全新环境、纯 Telegram 群、旧版 v1 与旧版 v2.x，并按需路由至对应子手册。"
version: 1.0.0
license: MIT
---

# muse-team-kit 统一总控入口

> **只需这一份文件，覆盖全生命周期**：
> - 先用**纯只读探针**盘点本机已装模块、版本状态与脱敏运行态；
> - 再输出**当前状态卡 + 动态行动菜单**（或按你随手附带的意图直达处理）；
> - 兼容**全新未装环境**、**仅用 Telegram 多 AI 群**、**旧版 v1（`MuseAutoApprove/work/`）**与**旧版 v2.x**，升级时自动优先读取远端新版 `update.md`，避免旧本地脚本覆盖或遗漏迁移步骤。

---

## 执行原则（仅针对本次会话，不写入长期记忆）

1. **先只读盘点，严禁先动手**：先执行步骤 1 的纯只读探针——**不运行仓库内的 JS/Node 代码、不装依赖、不改文件、不停进程、不打印 Cookie/密码/Token/原始代理 URL**。
2. **状态卡 + 动态菜单，支持直达模式**：
   - 用户**仅发送本入口文件**（未附带具体操作要求）时：先展示状态卡和行动菜单，等用户回复编号或自然语言后再按需读取对应子手册执行；
   - 用户**发送时已附带具体诉求**（如“顺便查下有没有更新，有就升”、“把自动审批延时改成 2 秒”、“只装无浏览器客户端”）：盘点后直接命中对应项处理；若用户要求检查更新且 `UPDATE_ACTION=up_to_date`，直接回报当前版本并结束，不触发拉代码、测试或重启。
3. **升级与旧版兼容保障**：
   - 本入口兼容未克隆仓库的全新环境、仅存在 `./.tg-collab/` 的纯 Telegram 群环境、尚无 `start.md` / `update.md` 的旧版 v1，以及本地 `update.md` 落后的旧版 v2.x；
   - 执行升级且 `HAS_LOCAL_UPDATE_MD=no` 或 `UPDATE_MD_CHANGED=yes` 时，优先通过 `git -C "$REPO" show "$UPSTREAM:update.md"`（非 git 目录则读取 `https://raw.githubusercontent.com/he1pu/muse-team-kit/main/update.md`）获取最新升级指南；**严禁在迁移旧版 v1 数据前直接 `git pull` 或 `git clean -xdf`**。

---

## 步骤 1：纯只读环境、模块与版本盘点

```bash
NODE_VERSION="$(node -v 2>/dev/null || echo none)"
echo "NODE_VERSION=$NODE_VERSION"

# 1) 检查 Telegram 多 AI 协作目录（当前工作区 ./.tg-collab 或 $HOME/.tg-collab）
TG_COLLAB_DIR=""
if [ -d "./.tg-collab" ]; then
  TG_COLLAB_DIR="$(cd "./.tg-collab" && pwd)"
elif [ -d "$HOME/.tg-collab" ]; then
  TG_COLLAB_DIR="$(cd "$HOME/.tg-collab" && pwd)"
fi

if [ -n "$TG_COLLAB_DIR" ]; then
  TG_COLLAB_INSTALLED="yes"
  [ -f "$TG_COLLAB_DIR/charter.md" ] && TG_CHARTER="yes" || TG_CHARTER="no"
  [ -f "$TG_COLLAB_DIR/state.yaml" ] && TG_STATE="yes" || TG_STATE="no"
  [ -f "$TG_COLLAB_DIR/bootstrap_checkpoint.yaml" ] && TG_CHECKPOINT="yes" || TG_CHECKPOINT="no"
else
  TG_COLLAB_INSTALLED="no"
  TG_CHARTER="no"
  TG_STATE="no"
  TG_CHECKPOINT="no"
fi

# 2) 自动探测 muse-team-kit 安装目录（兼容 v1 指向 .../MuseAutoApprove）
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

if [ "$COUNT" -eq 0 ]; then
  echo "TG_COLLAB_INSTALLED=$TG_COLLAB_INSTALLED TG_COLLAB_DIR=${TG_COLLAB_DIR:-none} TG_CHARTER=$TG_CHARTER TG_STATE=$TG_STATE TG_CHECKPOINT=$TG_CHECKPOINT"
  echo "REPO_INSTALLED=no"
  echo "UPDATE_ACTION=not_installed"
  exit 0
elif [ "$COUNT" -gt 1 ]; then
  echo "TG_COLLAB_INSTALLED=$TG_COLLAB_INSTALLED TG_COLLAB_DIR=${TG_COLLAB_DIR:-none} TG_CHARTER=$TG_CHARTER TG_STATE=$TG_STATE TG_CHECKPOINT=$TG_CHECKPOINT"
  echo "REPO_INSTALLED=multiple"
  echo "FOUND_MULTIPLE_REPOS:"
  printf '%s\n' "$FOUND_REPOS"
  echo "UPDATE_ACTION=select_repo"
  exit 0
fi

REPO="$FOUND_REPOS"
cd "$REPO"

# 若工作区根目录未发现 .tg-collab，补充检查仓库根目录
if [ "$TG_COLLAB_INSTALLED" = "no" ] && [ -d "$REPO/.tg-collab" ]; then
  TG_COLLAB_INSTALLED="yes"
  TG_COLLAB_DIR="$REPO/.tg-collab"
  [ -f "$TG_COLLAB_DIR/charter.md" ] && TG_CHARTER="yes" || TG_CHARTER="no"
  [ -f "$TG_COLLAB_DIR/state.yaml" ] && TG_STATE="yes" || TG_STATE="no"
  [ -f "$TG_COLLAB_DIR/bootstrap_checkpoint.yaml" ] && TG_CHECKPOINT="yes" || TG_CHECKPOINT="no"
fi

echo "TG_COLLAB_INSTALLED=$TG_COLLAB_INSTALLED TG_COLLAB_DIR=${TG_COLLAB_DIR:-none} TG_CHARTER=$TG_CHARTER TG_STATE=$TG_STATE TG_CHECKPOINT=$TG_CHECKPOINT"
echo "REPO_INSTALLED=yes"
echo "DETECTED_REPO=$REPO"

# 3) 识别旧版 v1 / 新版 v2 及已部署模块
if [ -d "$REPO/MuseAutoApprove/work" ] || [ -f "$REPO/MuseAutoApprove/data/cookies.json" ] || [ -f "$REPO/MuseAutoApprove/data/credentials.json" ]; then
  MODE="v1_to_v2"
else
  MODE="v2_update"
fi

[ -f "$REPO/muse-core/package.json" ] && HAS_CORE="yes" || HAS_CORE="no"
[ -f "$REPO/MuseAutoApprove/muse-daemon.cjs" ] && HAS_AUTO_APPROVE="yes" || HAS_AUTO_APPROVE="no"
[ -f "$REPO/MuseClient/muse-cli.cjs" ] && HAS_CLIENT="yes" || HAS_CLIENT="no"
[ -f "$REPO/update.md" ] && HAS_LOCAL_UPDATE_MD="yes" || HAS_LOCAL_UPDATE_MD="no"
[ -f "$REPO/start.md" ] && HAS_LOCAL_START_MD="yes" || HAS_LOCAL_START_MD="no"

echo "DETECTED_MODE=$MODE"
echo "HAS_CORE=$HAS_CORE HAS_AUTO_APPROVE=$HAS_AUTO_APPROVE HAS_CLIENT=$HAS_CLIENT HAS_LOCAL_UPDATE_MD=$HAS_LOCAL_UPDATE_MD HAS_LOCAL_START_MD=$HAS_LOCAL_START_MD"

# 4) 纯只读比对远端版本差异
if [ -d "$REPO/.git" ]; then
  if git fetch --quiet 2>/dev/null; then FETCH_OK="yes"; else FETCH_OK="no"; fi
  UPSTREAM="$(git rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null || echo 'origin/main')"
  if ! git rev-parse --verify -q "$UPSTREAM" >/dev/null 2>&1; then
    UPSTREAM=""
  fi
  LOCAL_SHA="$(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
  REMOTE_SHA="unknown"
  [ -n "$UPSTREAM" ] && REMOTE_SHA="$(git rev-parse --short "$UPSTREAM" 2>/dev/null || echo unknown)"
  BEHIND="unknown"
  [ -n "$UPSTREAM" ] && BEHIND="$(git rev-list --count "HEAD..$UPSTREAM" 2>/dev/null || echo unknown)"
  CODE_CHANGED="0"
  UPDATE_MD_CHANGED="no"
  AGENT_DEPLOY_CHANGED="no"
  if [ -n "$UPSTREAM" ] && [ "$BEHIND" != "unknown" ] && [ "$BEHIND" -gt 0 ] 2>/dev/null; then
    CODE_CHANGED="$(git diff --name-only "HEAD..$UPSTREAM" -- muse-core MuseAutoApprove MuseClient ':!*.md' 2>/dev/null | grep -c . || true)"
    [ -n "$(git diff --name-only "HEAD..$UPSTREAM" -- update.md 2>/dev/null)" ] && UPDATE_MD_CHANGED="yes"
    [ -n "$(git diff --name-only "HEAD..$UPSTREAM" -- agent-deploy.md 2>/dev/null)" ] && AGENT_DEPLOY_CHANGED="yes"
  fi
else
  FETCH_OK="no_git"
  UPSTREAM=""
  LOCAL_SHA="no_git"
  REMOTE_SHA="no_git"
  BEHIND="no_git"
  CODE_CHANGED="unknown"
  UPDATE_MD_CHANGED="unknown"
  AGENT_DEPLOY_CHANGED="unknown"
fi

TG_TEMPLATE_OUTDATED="na"
if [ "$TG_COLLAB_INSTALLED" = "yes" ] && [ -f "$REPO/agent-deploy.md" ]; then
  TG_TEMPLATE_OUTDATED="no"
  if [ -f "$TG_COLLAB_DIR/template-agent-deploy.md" ] && ! cmp -s "$REPO/agent-deploy.md" "$TG_COLLAB_DIR/template-agent-deploy.md"; then
    TG_TEMPLATE_OUTDATED="yes"
  fi
fi

# 5) 纯只读检查依赖完整度、遗留配置与守护进程状态
DEPS_NEED_INSTALL="no"
if [ "$HAS_CORE" = "no" ] || [ ! -d "$REPO/muse-core/node_modules" ] || [ ! -f "$REPO/muse-core/node_modules/.package-lock.json" ] || [ "$REPO/muse-core/package.json" -nt "$REPO/muse-core/node_modules/.package-lock.json" ] || { [ -f "$REPO/muse-core/package-lock.json" ] && [ "$REPO/muse-core/package-lock.json" -nt "$REPO/muse-core/node_modules/.package-lock.json" ]; }; then
  DEPS_NEED_INSTALL="yes"
fi

LEGACY_SYSTEMD="no"
if [ -f /etc/systemd/system/muse-auto-approve.service ] && grep -Eq -- '(--loop|MUSE_PROXY=)' /etc/systemd/system/muse-auto-approve.service 2>/dev/null; then
  LEGACY_SYSTEMD="yes"
fi

DAEMON_LINE="$(pgrep -fa '[m]use-daemon\.cjs' 2>/dev/null | head -n1 || true)"
[ -n "$DAEMON_LINE" ] && DAEMON_RUNNING="yes" || DAEMON_RUNNING="no"
LEGACY_DAEMON="no"
printf '%s' "$DAEMON_LINE" | grep -q -- '--loop' && LEGACY_DAEMON="yes"

DAEMON_STALE="no"
if [ -n "$DAEMON_LINE" ] && [ -d "$REPO/.git" ]; then
  DAEMON_PID="${DAEMON_LINE%% *}"
  DAEMON_ETIME="$(ps -o etime= -p "$DAEMON_PID" 2>/dev/null | awk '{print $1}' || true)"
  ELAPSED="$(printf '%s\n' "$DAEMON_ETIME" | awk '{ d=0; s=$1; if (index(s,"-")) { split(s,a,"-"); d=a[1]; s=a[2]; } n=split(s,t,":"); if (n==2) print d*86400+t[1]*60+t[2]; else if (n==3) print d*86400+t[1]*3600+t[2]*60+t[3]; else print -1; }')"
  LAST_CODE_TS="$(git log -1 --format=%ct -- muse-core MuseAutoApprove ':!*.md' 2>/dev/null || echo 0)"
  if [ -n "$ELAPSED" ] && [ "$ELAPSED" -ge 0 ] 2>/dev/null && [ "$LAST_CODE_TS" -gt 0 ] 2>/dev/null; then
    DAEMON_START_TS=$(( $(date +%s) - ELAPSED ))
    [ "$DAEMON_START_TS" -lt "$LAST_CODE_TS" ] && DAEMON_STALE="yes"
  fi
fi

SYSTEMD_STATUS="$(systemctl is-active muse-auto-approve 2>/dev/null || echo inactive_or_none)"

# 6) 脱敏检查共享数据目录与熔断/停机标记（只看是否存在，不打印内容）
DATA_DIR="${MUSE_DATA_DIR:-$REPO/data}"
LEGACY_DATA_DIR="$REPO/MuseAutoApprove/data"

check_data_flag() {
  local fname="$1"
  if [ -f "$DATA_DIR/$fname" ] || { [ "$MODE" = "v1_to_v2" ] && [ -f "$LEGACY_DATA_DIR/$fname" ]; }; then
    echo "yes"
  else
    echo "no"
  fi
}

HAS_COOKIES="$(check_data_flag cookies.json)"
HAS_CREDENTIALS="$(check_data_flag credentials.json)"
HAS_PROXY_CONFIG="$(check_data_flag proxy.json)"
HAS_POLICY_FILE="$(check_data_flag policy.json)"
HAS_LOGIN_BLOCKED="$(check_data_flag LOGIN_BLOCKED)"
HAS_STOP_FILE="$(check_data_flag muse-daemon.stop)"

# 7) 综合判定更新动作
if [ "$MODE" = "v1_to_v2" ]; then
  UPDATE_ACTION="upgrade"
elif [ "$FETCH_OK" = "no" ]; then
  UPDATE_ACTION="fetch_failed"
elif [ "$FETCH_OK" = "no_git" ] || [ "$BEHIND" = "unknown" ]; then
  UPDATE_ACTION="upgrade"
elif [ "$DEPS_NEED_INSTALL" = "yes" ] || [ "$LEGACY_SYSTEMD" = "yes" ] || [ "$LEGACY_DAEMON" = "yes" ] || [ "$DAEMON_STALE" = "yes" ]; then
  UPDATE_ACTION="upgrade"
elif [ "$BEHIND" -eq 0 ]; then
  UPDATE_ACTION="up_to_date"
elif [ "$CODE_CHANGED" -eq 0 ]; then
  UPDATE_ACTION="docs_only"
else
  UPDATE_ACTION="upgrade"
fi

echo "LOCAL_SHA=$LOCAL_SHA REMOTE_SHA=$REMOTE_SHA BEHIND=$BEHIND CODE_CHANGED=$CODE_CHANGED FETCH_OK=$FETCH_OK UPDATE_MD_CHANGED=$UPDATE_MD_CHANGED AGENT_DEPLOY_CHANGED=$AGENT_DEPLOY_CHANGED TG_TEMPLATE_OUTDATED=$TG_TEMPLATE_OUTDATED"
echo "DEPS_NEED_INSTALL=$DEPS_NEED_INSTALL LEGACY_SYSTEMD=$LEGACY_SYSTEMD LEGACY_DAEMON=$LEGACY_DAEMON DAEMON_STALE=$DAEMON_STALE"
echo "DAEMON_RUNNING=$DAEMON_RUNNING SYSTEMD_STATUS=$SYSTEMD_STATUS"
echo "HAS_COOKIES=$HAS_COOKIES HAS_CREDENTIALS=$HAS_CREDENTIALS HAS_PROXY_CONFIG=$HAS_PROXY_CONFIG HAS_POLICY_FILE=$HAS_POLICY_FILE HAS_LOGIN_BLOCKED=$HAS_LOGIN_BLOCKED HAS_STOP_FILE=$HAS_STOP_FILE"
echo "UPDATE_ACTION=$UPDATE_ACTION"

if [ -n "$UPSTREAM" ] && [ "$BEHIND" != "unknown" ] && [ "$BEHIND" -gt 0 ] 2>/dev/null; then
  echo "PENDING_COMMITS:"
  git log --oneline "HEAD..$UPSTREAM"
fi
```

*(若 `REPO_INSTALLED=multiple`，先列目录请用户指定后再设 `MUSE_REPO=<所选路径>` 重跑步骤 1。)*

---

## 步骤 2：向用户输出状态卡与下一步行动菜单

根据步骤 1 的只读探测结果，用简洁的大白话输出下面两段内容（若用户在发消息时已明确指定动作，则直接跳过展示菜单并执行步骤 3 对应项）：

### 1. 当前环境状态卡
- **仓库与版本**：
  - 未安装（`REPO_INSTALLED=no`）→「尚未拉取 `muse-team-kit` 仓库」
  - 已是最新（`UPDATE_ACTION=up_to_date`）→「已是最新版本（`<LOCAL_SHA>`），无需更新或重启」
  - 仅文档更新（`UPDATE_ACTION=docs_only`）→「有 `<BEHIND>` 个纯文档更新，运行时代码无变化」
  - 需要升级/迁移（`UPDATE_ACTION=upgrade`）→ 标明原因（如旧版 v1 待迁移、发现 `<BEHIND>` 个新提交含 `<CODE_CHANGED>` 处代码变更、缺少底座依赖、或运行中进程落后于当前代码）
  - 远端检查失败（`UPDATE_ACTION=fetch_failed`）→「暂时连不上远端检查更新（已保持现有环境不动）」
- **已安装模块**：
  - Telegram 多 AI 群：`已部署 / 未部署`（若 `TG_CHECKPOINT=yes`，高亮提醒有未完成的开局断点可续跑；若 `AGENT_DEPLOY_CHANGED=yes` 或 `TG_TEMPLATE_OUTDATED=yes`，提示 `agent-deploy.md` 有新版，可备份旧 `charter.md` 后平滑同步至 `./.tg-collab/`，保留现有群与花名册）
  - Muse 自动审批（`MuseAutoApprove`）：`运行中 / 已停止 / 未安装`（标注 `systemd` 或后台进程）
  - Muse 无浏览器客户端（`MuseClient`）：`已安装 / 未安装`
- **共享凭据与告警（脱敏）**：
  - 会话：`已有登录会话 / 暂无会话`；代理：`已配置共享代理 / 默认直连`；
  - 若 `HAS_LOGIN_BLOCKED=yes` 或 `HAS_STOP_FILE=yes`，高亮提示存在登录熔断或人工停机标记。

### 2. 下一步行动菜单（按当前已装状态动态标注）

请回复编号（可多选，如 `1` 或 `3,4`）或直接用大白话告诉我你要做什么：

1. **安装 / 增装模块**（Telegram 多 AI 群 / 自动审批 / 无浏览器客户端；已装项标注“已安装”，同目录自动复用会话与代理）
2. **检查与升级更新**（若 `up_to_date` 标注“已是最新，无需操作”；有更新或旧版 v1 迁移项时列出 `PENDING_COMMITS` 摘要）
3. **查看配置与运行状态**（支持查全部总览或指定模块：审批策略/延时、共享代理、登录态与额度、托管方式、TG 群协作角色与花名册）
4. **修改配置与参数**（热切审批策略或延时、切换共享代理/直连、配置多账号独立 `data` 目录、改平台权限/浏览器/安全存储、改 TG 群规或成员信任度）
5. **服务启停与模式切换**（自动审批启动/优雅停止/暂停批单不断会话/恢复/重启；TG 群「全体停手 / 恢复协作」）
6. **账号登录、续期与解除熔断**（邮箱 OTP / 密码 / Cookie 登录、查剩余额度、解除 `LOGIN_BLOCKED`、新增第二账号）
7. **健康体检、看日志与故障排查**（`--check` 体检、近期守护/审批日志、VM 健康与挂起审批单、整机重建后自愈恢复、TG 群排障）
8. **日常快捷操作** *(已装 `MuseClient` 时展示)*（主聊/旁聊对话、响应安全存储密码卡片、连接器 OAuth、设备管理、导出数据）
9. **卸载与残留清理** *(高危操作，需二次确认)*（按模块卸载 / 无痕退出 TG 群删 `./.tg-collab/` / 清理 v1 迁移旧残留 / 彻底卸载整套）

---

## 步骤 3：按用户选择按需加载子手册并执行

| 用户选择 | 按需加载的子手册与执行方式（**不预加载无关手册**） |
| :--- | :--- |
| **1. 安装 / 增装** | • **仅装 Telegram 多 AI 群**：不需克隆全仓，直接读取 `$REPO/agent-deploy.md`（若未克隆仓库则读 `https://raw.githubusercontent.com/he1pu/muse-team-kit/main/agent-deploy.md`）按流程执行。<br>• **装 `MuseAutoApprove`**：未克隆时先克隆到 `$HOME/workspace/muse-team-kit`（或用户指定持久目录），再按 `$REPO/muse-auto-approve.md` 执行。<br>• **装 `MuseClient`**：同上，按 `$REPO/muse-client.md` 执行。<br>• **多选同装**：按需依次执行，同目录下自动共用 `muse-core/`、`data/cookies.json` 与 `data/proxy.json`。 |
| **2. 升级 / 更新** | • **`up_to_date`**：直接汇报当前版本与守护状态并结束（若同时检测到 `TG_TEMPLATE_OUTDATED=yes`，可顺便询问是否将新版 `agent-deploy.md` 平滑同步进 `./.tg-collab/`，自动备份旧 `charter.md` 并完整保留 `state.yaml`）。<br>• **`docs_only`**：仅执行 `git -C "$REPO" pull --ff-only` 同步文档（绝不重启 `MuseAutoApprove`）；若 `TG_COLLAB_INSTALLED=yes` 且 `AGENT_DEPLOY_CHANGED=yes`，同步后询问是否顺带备份并刷新 `./.tg-collab/charter.md` 与 `template-agent-deploy.md`（保留原群与花名册）。<br>• **`fetch_failed`**：如实说明无法连接远端，保持现状不改动。<br>• **`upgrade`（含旧版 `v1_to_v2`）**：**优先获取最新升级指南**——若 `HAS_LOCAL_UPDATE_MD=no` 或 `UPDATE_MD_CHANGED=yes`，先用 `git -C "$REPO" show "$UPSTREAM:update.md"` 读取远端新版 `update.md`（非 git 安装读取 `https://raw.githubusercontent.com/he1pu/muse-team-kit/main/update.md`）；否则直接读 `$REPO/update.md`。**严禁在执行旧版 v1 数据迁移步骤前先行 `git pull`**，按 `update.md` 步骤 2~6 执行。 |
| **3. 查看配置与状态** | 根据用户想看的范围（全部或指定模块）直接运行只读命令并脱敏汇报：<br>• **共享代理**：`node "$REPO/muse-core/lib/proxy.cjs" get`（自动脱敏账号密码）<br>• **自动审批**：`node "$REPO/MuseAutoApprove/muse-daemon.cjs" --check` 与 `node "$REPO/MuseAutoApprove/lib/policy.cjs" show`<br>• **客户端与额度**：`node "$REPO/MuseClient/muse-cli.cjs" auth status` 与 `node "$REPO/MuseClient/muse-cli.cjs" quota`<br>• **TG 多 AI 群**：读取 `$TG_COLLAB_DIR/state.yaml` 摘要角色、绑定群与当前规矩版本（严禁输出任何 Bot Token 或个人隐私） |
| **4. 修改配置与参数** | • **审批策略 / 延时热切**：`node "$REPO/MuseAutoApprove/lib/policy.cjs" set ...`（收紧/暂停/改延时可直接热切；**放宽为 `allow_always` 或 `scope=entity` 必须先经用户明确确认**）。<br>• **共享代理 / 直连**：`node "$REPO/muse-core/lib/proxy.cjs" set <url>` 或 `clear`（双方 ≤ 2 秒热生效）。<br>• **多账号隔离**：提示可通过 `--data-dir <目录>` 或 `MUSE_DATA_DIR` 隔离。<br>• **平台权限 / 浏览器 / 安全存储**：参照 `$REPO/muse-client.md`（遵循“先对话让 AI 自理，无权限再走接口”）。<br>• **TG 群规 / 称呼 / 信任度 / 更换节点 Bot**：参照 `$REPO/agent-deploy.md` 与 `./.tg-collab/charter.md`（提权或更换 `ceo` 绑定 Bot 需创始人亲批；更换/自换绑节点 Bot 见模块 C.4）。 |
| **5. 启停与模式切换** | • **自动审批**：参照 `$REPO/muse-auto-approve.md` 第七章（`touch data/muse-daemon.stop` 优雅停止、`systemctl` 启停、或热切 `paused` / 恢复）。<br>• **TG 群协作**：在对应群或由总管执行「全体停手 / 恢复协作」。 |
| **6. 登录与解熔断** | • **登录 / 补登**：参照 `$REPO/muse-auto-approve.md`（OTP 读取邮箱前须先向用户说明检索范围并经本次同意）或 `$REPO/muse-client.md` 第三章。<br>• **解除熔断**：提醒用户去网页端确认账号正常后，经确认清理 `data/LOGIN_BLOCKED` 与 `data/login-attempts.json`。<br>• **更换 / 自换绑节点 TG Bot**：按 `$REPO/agent-deploy.md` 模块 C.4 执行（先开 Bot-to-Bot 与隐私模式，再替换本地 Token 并同步群内 `user_id`，更换 `ceo` 须创始人亲批）。 |
| **7. 体检与排障** | • **自动审批**：执行 `--check`、查看 `log/daemon-log.ndjson` 与 `log/auto-approve-log.ndjson`；若整机重建服务丢失，按 `$REPO/muse-auto-approve.md` 第八章 8.1 节自愈补回。<br>• **客户端**：参照 `$REPO/muse-client.md` 第六章第 2 节（`auth status`、`vm health`、`quota`、`approval list`）。<br>• **TG 群**：参照 `$REPO/README.md` 排障表或 `$REPO/agent-deploy.md` 排查 `Bot-to-Bot Communication Mode`（`@BotFather` 小程序 `Open → Bot Settings`）、`Group Privacy`（改完需踢出重拉）或超级群 ID 变更。 |
| **8. 日常快捷操作** | 按 `$REPO/muse-client.md` 第四章执行（主聊/旁聊、`vault fulfill-card`、`connectors connect`、`devices`、`data export` 等；高危操作必须 `--confirm` 且经用户确认）。 |
| **9. 卸载与清理** | **必须先向用户确认具体清理范围**再执行：<br>• 仅卸 `MuseAutoApprove` / 仅卸 `MuseClient`：按对应手册卸载小节保留共享 `muse-core/` 与会话；<br>• 无痕退出 TG 群：删掉 `./.tg-collab/` 目录与入口文件末尾 `TG-COLLAB` 标记行；<br>• 清理 v1 迁移旧残留或彻底卸载整套：停止进程与服务后经最终确认再删除。 |
