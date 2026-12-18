---
name: muse-update
description: "安全更新与升级 muse-team-kit（MuseAutoApprove / MuseClient / muse-core）：先运行纯只读版本与运行态检查（不执行仓库代码、不改文件、不停进程），若已为最新版本则立即汇报并结束；仅当检测到新提交、纯文档更新或旧版 v1（MuseAutoApprove/work/ 与 MuseAutoApprove/data/）待迁移时才按需执行对应步骤，全程保留登录会话与策略。触发词：更新、升级、update.md、迁移。"
version: 2.1.1
license: MIT
---

# muse-team-kit 升级与更新指南

> **一份文件通吃两种场景，且默认只读检查优先**：
> - **先做纯只读检查**：步骤 1 只检查目录、远端差异与本地文件/进程状态；若本地已是最新版本且运行正常，**直接汇报并结束**，不拉代码、不装依赖、不重启守护；
> - **旧版 v1 → 新版 v2 升级迁移**（旧版代码在 `MuseAutoApprove/work/`、会话在 `MuseAutoApprove/data/`）；
> - **新版 v2.x 日常更新**（已采用 `muse-core/` + `MuseAutoApprove/` + `MuseClient/` + 根目录共享 `data/` 架构）。
>
> **全程保留原有登录会话与策略配置**，安全完成升级与验收。

---

## 执行原则与安全边界（仅针对本次更新）

1. **先只读检查，无更新直接结束**：先执行步骤 1（仅做目录探测、`git fetch` 与本地文件/进程状态检查，不运行仓库脚本、不装依赖、不改文件、不停进程）。若 `UPDATE_ACTION=up_to_date`，直接汇报当前版本并结束（跳过步骤 2~6）；若 `UPDATE_ACTION=docs_only`（仅文档更新，无运行时代码变更），仅执行 `git pull --ff-only` 同步文档并结束，无需停进程、装依赖、跑自测或重启；若 `UPDATE_ACTION=fetch_failed`，如实汇报远端检查失败并停止，绝不误报“已是最新”也不停服务。
2. **安全检查与确认边界**：若当前运行环境的安全策略在执行拉代码、装依赖、跑自测或重启守护前要求用户确认，先完成步骤 1 的纯只读检查；已是最新直接结束不再打扰用户，**仅当确认存在新版本或旧版待迁移项时**，再把步骤 1 输出的待更新提交摘要（`PENDING_COMMITS`）与升级原因呈现给用户确认后继续步骤 2~6。
3. **凭据保护红线**：严禁使用 `git clean -xdf` 或删除用户已有会话与凭据文件（`data/`、`MuseAutoApprove/data/`）。

### 步骤 1：纯只读探测仓库路径、版本差异与运行态（无更新直接结束）

```bash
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
  echo "未自动发现已安装的 muse-team-kit，请向用户确认安装路径并用 MUSE_REPO=<路径> 重新执行。"
  exit 1
elif [ "$COUNT" -gt 1 ]; then
  echo "FOUND_MULTIPLE_REPOS:"
  printf '%s\n' "$FOUND_REPOS"
  echo "发现多个安装目录，请向用户确认要升级/更新哪一个，并设置 MUSE_REPO=<路径>。"
  exit 1
fi

REPO="$FOUND_REPOS"
echo "DETECTED_REPO=$REPO"
cd "$REPO"

# 判定当前是否为旧版 v1（存在 MuseAutoApprove/work 或 MuseAutoApprove/data/cookies.json）
if [ -d "$REPO/MuseAutoApprove/work" ] || [ -f "$REPO/MuseAutoApprove/data/cookies.json" ] || [ -f "$REPO/MuseAutoApprove/data/credentials.json" ]; then
  MODE="v1_to_v2"
else
  MODE="v2_update"
fi
echo "DETECTED_MODE=$MODE"

# 纯只读比对远端版本差异（不改工作区、不跑仓库脚本）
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
  if [ -n "$UPSTREAM" ] && [ "$BEHIND" != "unknown" ] && [ "$BEHIND" -gt 0 ] 2>/dev/null; then
    CODE_CHANGED="$(git diff --name-only "HEAD..$UPSTREAM" -- muse-core MuseAutoApprove MuseClient ':!*.md' 2>/dev/null | grep -c . || true)"
  fi
else
  FETCH_OK="no_git"
  UPSTREAM=""
  LOCAL_SHA="no_git"
  REMOTE_SHA="no_git"
  BEHIND="no_git"
  CODE_CHANGED="unknown"
fi

# 纯只读检查本地 v2 依赖完整度、遗留配置与守护进程是否落后于当前代码
DEPS_NEED_INSTALL="no"
if [ ! -d "$REPO/muse-core/node_modules" ] || [ ! -f "$REPO/muse-core/node_modules/.package-lock.json" ] || [ "$REPO/muse-core/package.json" -nt "$REPO/muse-core/node_modules/.package-lock.json" ] || { [ -f "$REPO/muse-core/package-lock.json" ] && [ "$REPO/muse-core/package-lock.json" -nt "$REPO/muse-core/node_modules/.package-lock.json" ]; }; then
  DEPS_NEED_INSTALL="yes"
fi

LEGACY_SYSTEMD="no"
if [ -f /etc/systemd/system/muse-auto-approve.service ] && grep -Eq -- '(--loop|MUSE_PROXY=)' /etc/systemd/system/muse-auto-approve.service 2>/dev/null; then
  LEGACY_SYSTEMD="yes"
fi

DAEMON_LINE="$(pgrep -fa '[m]use-daemon\.cjs' 2>/dev/null | head -n1 || true)"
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

echo "LOCAL_SHA=$LOCAL_SHA REMOTE_SHA=$REMOTE_SHA BEHIND=$BEHIND CODE_CHANGED=$CODE_CHANGED FETCH_OK=$FETCH_OK"
echo "DEPS_NEED_INSTALL=$DEPS_NEED_INSTALL LEGACY_SYSTEMD=$LEGACY_SYSTEMD LEGACY_DAEMON=$LEGACY_DAEMON DAEMON_STALE=$DAEMON_STALE"
echo "UPDATE_ACTION=$UPDATE_ACTION"
if [ -n "$UPSTREAM" ] && [ "$BEHIND" != "unknown" ] && [ "$BEHIND" -gt 0 ] 2>/dev/null; then
  echo "PENDING_COMMITS:"
  git log --oneline "HEAD..$UPSTREAM"
fi

# 检查当前守护运行方式与已部署模块
pgrep -fa "[m]use-daemon.cjs" || true
systemctl is-active muse-auto-approve 2>/dev/null || true
```

**根据步骤 1 输出的 `UPDATE_ACTION` 决定下一步（步骤 2~6 仅在 `UPDATE_ACTION=upgrade` 时执行）**：
- `UPDATE_ACTION=up_to_date`：**已是最新且运行态完整，立即停止**，直接告知用户当前提交（`LOCAL_SHA`）与守护状态，**不要**执行步骤 2~6，也**不要**重启守护进程。
- `UPDATE_ACTION=docs_only`：**远端仅有文档更新（`CODE_CHANGED=0`）且本地运行态正常**，只需运行 `git -C "$REPO" pull --ff-only` 同步文档并汇报更新摘要即可结束，无需停进程、重装依赖、跑测试或重启守护。*(若本机同时部署了 `./.tg-collab/` 且本次更新包含 `agent-deploy.md`，可询问用户是否顺便将旧 `charter.md` 备份至 `snapshots/` 并平滑刷新 `./.tg-collab/` 宪章与模板——全程保留原群与 `state.yaml`，无需重建群。)*
- `UPDATE_ACTION=fetch_failed`：**无法连接远端检查更新**，直接如实汇报给用户并停止，不要误报“已是最新”，也不要停掉现有守护。
- `UPDATE_ACTION=upgrade`：存在新代码提交、旧版 `v1_to_v2` 迁移项或缺失依赖/陈旧服务配置；若当前环境需要用户确认才可执行代码变更或重启，先向用户展示 `PENDING_COMMITS` 与触发原因，获准后继续步骤 2~6。

### 步骤 2：（仅 `UPDATE_ACTION=upgrade` 执行）暂存旧代理配置并优雅停止守护进程（若仅装了 `MuseClient` 可跳过停进程）

```bash
# 先探测并暂存旧版部署中的代理配置（systemd / 进程参数 / 当前环境），防止稍后重写 service 时丢失代理
LEGACY_PROXY="$(node -e '
const fs = require("fs");
const svcFile = process.env.MUSE_SVC_FILE || "/etc/systemd/system/muse-auto-approve.service";
const psArgs = process.argv[1] || "";
const isSet = v => v && !/^(direct|none)$/i.test(String(v).trim());
function extractFromCmd(s) {
  let m = /(?:^|\s)--proxy=(?:"([^"]*)"|'\''([^'\'']*)'\''|([^\s"'\'']+))/.exec(s);
  const v1 = m && (m[1] ?? m[2] ?? m[3]);
  if (isSet(v1)) return v1.trim();
  m = /(?:^|\s)--proxy\s+(?:"([^"]*)"|'\''([^'\'']*)'\''|([^\s"'\'']+))/.exec(s);
  const v2 = m && (m[1] ?? m[2] ?? m[3]);
  if (v2 && !v2.startsWith("--") && isSet(v2)) return v2.trim();
  return "";
}
let found = "";
if (fs.existsSync(svcFile)) {
  const txt = fs.readFileSync(svcFile, "utf8");
  for (const line of txt.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (/^Environment=/.test(trimmed)) {
      const m = /MUSE_PROXY=(?:"([^"]*)"|'\''([^'\'']*)'\''|([^\s"'\'']+))/.exec(trimmed);
      const val = m && (m[1] ?? m[2] ?? m[3]);
      if (isSet(val)) { found = val.trim(); break; }
    }
    if (/^ExecStart=/.test(trimmed)) {
      const val = extractFromCmd(trimmed);
      if (val) { found = val; break; }
    }
  }
}
if (!found) found = extractFromCmd(psArgs);
if (!found && isSet(process.env.MUSE_PROXY)) found = process.env.MUSE_PROXY.trim();
if (found) process.stdout.write(found);
' "$(ps -eo args= 2>/dev/null | grep '[m]use-daemon\.cjs' || true)")"
[ -n "$LEGACY_PROXY" ] && echo "LEGACY_PROXY_DETECTED=yes" || echo "LEGACY_PROXY_DETECTED=no"

HAD_DAEMON=0
if pgrep -fa "[m]use-daemon.cjs" >/dev/null 2>&1 || systemctl is-active -q muse-auto-approve 2>/dev/null; then
  HAD_DAEMON=1
fi
echo "HAD_DAEMON=$HAD_DAEMON"

systemctl stop muse-auto-approve 2>/dev/null || true

# 兼容停止旧版（MuseAutoApprove/data/）与新版（data/）守护
if [ -d "$REPO/MuseAutoApprove/data" ]; then
  touch "$REPO/MuseAutoApprove/data/muse-daemon.stop"
fi
if [ -d "$REPO/data" ]; then
  touch "$REPO/data/muse-daemon.stop"
fi
[ "$HAD_DAEMON" -eq 1 ] && sleep 6
pgrep -fa "[m]use-daemon.cjs" || echo "daemon stopped"
```

### 步骤 3：（仅 `v1_to_v2` 执行）迁移敏感数据到共享 `data/`（保留 `600` 权限）

> 只迁移业务数据文件，**不要**把旧的 `.pid` 或 `.stop` 拷过去。

```bash
mkdir -p "$REPO/data" "$REPO/log"
chmod 700 "$REPO/data" "$REPO/log"

if [ -d "$REPO/MuseAutoApprove/data" ]; then
  for f in cookies.json credentials.json muse-config.json policy.json proxy.json token-last.json LOGIN_BLOCKED login-attempts.json; do
    if [ -f "$REPO/MuseAutoApprove/data/$f" ] && [ ! -f "$REPO/data/$f" ]; then
      cp -p "$REPO/MuseAutoApprove/data/$f" "$REPO/data/$f"
      chmod 600 "$REPO/data/$f"
      echo "migrated: $f"
    fi
  done
fi
```

### 步骤 4：拉取最新代码、更新 `muse-core/` 依赖并运行离线自测

```bash
cd "$REPO"
[ -d "$REPO/.git" ] && git pull --ff-only

# 运行时依赖统一安装在 muse-core/（仅在缺失或 lockfile/package.json 变更时安装；首次装包弹 npmjs.org 审批请提醒用户点一次允许）
if [ ! -d "$REPO/muse-core/node_modules" ] || [ ! -f "$REPO/muse-core/node_modules/.package-lock.json" ] || [ "$REPO/muse-core/package.json" -nt "$REPO/muse-core/node_modules/.package-lock.json" ] || { [ -f "$REPO/muse-core/package-lock.json" ] && [ "$REPO/muse-core/package-lock.json" -nt "$REPO/muse-core/node_modules/.package-lock.json" ]; }; then
  npm --prefix "$REPO/muse-core" install --no-audit --no-fund
else
  echo "deps unchanged, skip npm install"
fi

# 按已存在的模块执行离线自测
npm --prefix "$REPO/muse-core" test
[ -d "$REPO/MuseAutoApprove" ] && npm --prefix "$REPO/MuseAutoApprove" test
[ -d "$REPO/MuseClient" ] && npm --prefix "$REPO/MuseClient" test
```

### 步骤 5：迁移旧代理、体检并重启新版 `MuseAutoApprove`（仅在原先运行或已安装自动审批时执行）

先将旧代理迁入共享 `data/proxy.json`（若有），再清除停止标记并做本地体检：

```bash
cd "$REPO"
if [ -n "${LEGACY_PROXY:-}" ]; then
  if [ ! -f "$REPO/data/proxy.json" ]; then
    node "$REPO/muse-core/lib/proxy.cjs" set "$LEGACY_PROXY"
  else
    echo "NOTE: 检测到旧代理配置且 data/proxy.json 已存在，请确认以下生效配置并与用户核对保留哪一个后再重写 systemd："
    node "$REPO/muse-core/lib/proxy.cjs" get
  fi
fi
# 解除当前 shell 中可能压住共享 data/proxy.json 热插拔的 MUSE_PROXY 覆盖
unset MUSE_PROXY

rm -f "$REPO/data/muse-daemon.stop"
node MuseAutoApprove/muse-daemon.cjs --check
# 期望输出「模式: 被动事件推送驱动」且「结论: 可以启动」（退出码 0）
```

* **若原环境使用 `systemd`**：更新 `/etc/systemd/system/muse-auto-approve.service`（新版为被动事件推送驱动，不再需要 `--loop 10000`；原 `Environment=MUSE_PROXY=...` 已迁入共享 `data/proxy.json`，新 unit 不再硬编码 `MUSE_PROXY`，升级后 `MuseAutoApprove` 与 `MuseClient` 统一走 `data/proxy.json` 且支持 ≤ 2 秒热插拔）：
  ```bash
  NODE_BIN="$(command -v node)"
  NODE_DIR="$(dirname "$NODE_BIN")"
  cat > /etc/systemd/system/muse-auto-approve.service <<EOF
  [Unit]
  Description=MuseAutoApprove Daemon
  After=network-online.target
  Wants=network-online.target

  [Service]
  Type=simple
  WorkingDirectory=${REPO}
  Environment=PATH=${NODE_DIR}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
  ConditionPathExists=!${REPO}/data/muse-daemon.stop
  ExecStart=${NODE_BIN} ${REPO}/MuseAutoApprove/muse-daemon.cjs --always --fallback-once
  Restart=on-failure
  RestartSec=10
  RestartPreventExitStatus=2 75

  [Install]
  WantedBy=multi-user.target
  EOF
  systemctl daemon-reload
  systemctl enable --now muse-auto-approve
  sleep 3
  systemctl is-active muse-auto-approve
  ```
* **若原环境使用 `nohup`**：
  ```bash
  cd "$REPO"
  nohup node MuseAutoApprove/muse-daemon.cjs --always --fallback-once >> log/muse-console.log 2>&1 &
  sleep 4
  pgrep -fa "[m]use-daemon.cjs"
  ```

### 步骤 6：升级后验收与旧残留提示

```bash
# 1) 若运行了自动审批：确认日志出现 connected 与 subscribed_push
[ -f "$REPO/log/daemon-log.ndjson" ] && tail -n 5 "$REPO/log/daemon-log.ndjson"

# 2) 若安装了 MuseClient：确认已直接复用同一份登录会话（无需重登）
if [ -d "$REPO/MuseClient" ]; then
  node "$REPO/MuseClient/muse-cli.cjs" auth status
  node "$REPO/MuseClient/muse-cli.cjs" quota
fi
```

* **仅 `v1_to_v2` 迁移收尾提示**：确认新版已正常运行后，可向用户确认安全清理旧目录残留（仅限已被新架构取代的旧副本）：
  - `MuseAutoApprove/node_modules/`（依赖已统一迁到 `muse-core/node_modules/`）
  - `MuseAutoApprove/data/` 与 `MuseAutoApprove/log/`（确认 `$REPO/data/` 已迁齐且新版跑通后再删）
* **升级验收完成后对用户说（自动汇报当前状态与可调项）**：验收通过后，用简洁的大白话向用户总结当前生效的运行状态（不用术语），并告知修改方式：
  - 说明已升级到事件推送驱动（无任务时不主动轮询，省资源），当前自动审批延时默认 `1 秒（1000ms）`（可调 `0~60000ms`），以及当前启用的审批策略、网络代理/直连方式、登录会话是否复用成功和后台托管方式；
  - 结尾明确告诉用户：**“如果以上策略、延时秒数、代理或启停方式有任何想调的，直接用自然语言告诉我怎么改就行，不用自己改配置或敲命令。”**

---

## 新旧命令与兼容性速查

| 用途 | 旧版（v1） | 新版（v2.1+） | 兼容性说明 |
| --- | --- | --- | --- |
| 安装/更新依赖 | `cd MuseAutoApprove && npm install` | `npm --prefix muse-core install` | 依赖统一收口至 `muse-core/` |
| 邮箱 OTP 发码 | `node MuseAutoApprove/work/login-lib.cjs --otp-start ...` | `node muse-core/lib/auth.cjs --otp-start ...`（或 `MuseClient/muse-cli.cjs auth otp-start`） | 会话统一落盘至 `data/cookies.json` |
| 邮箱 OTP 填码 | `node MuseAutoApprove/work/login-lib.cjs --otp-finish --code-stdin` | `node muse-core/lib/auth.cjs --otp-finish --code-stdin` | 同上 |
| 账号共享代理 | 仅支持环境变量 `MUSE_PROXY` | `node MuseClient/muse-cli.cjs proxy set <url>`（或 `node muse-core/lib/proxy.cjs set <url>`） | 写入 `data/proxy.json`，`MuseClient` 与 `MuseAutoApprove` 统一出口防风控；按 `update.md` 升级时自动把旧 `systemd` / 参数代理迁入 `data/proxy.json` 并解除环境变量硬编码，同时仍兼容 `MUSE_PROXY` 与 `--proxy`/`--no-proxy` |
| 启动自动审批 | `node MuseAutoApprove/muse-daemon.cjs --loop 10000 ...` | `node MuseAutoApprove/muse-daemon.cjs --always --fallback-once` | **v2.1 已改为被动事件推送驱动（零高频轮询，默认审批延时 `1000` 毫秒，支持 `--delay <ms>`）；旧 `--loop <ms>` 参数仍向后兼容、静默忽略不报错** |
| 热切策略 | `node MuseAutoApprove/work/policy.cjs set ...` | `node MuseAutoApprove/lib/policy.cjs set ...` | 生效速度由 ≤10 秒提升至 ≤2 秒；新增 `--delay <ms>` 热调整审批延时（0~60000ms） |
| 手动查审批 | `node MuseAutoApprove/work/muse-rpc.cjs list` | `node MuseClient/muse-cli.cjs approval list` | 需同时部署 `MuseClient/` |
| 优雅停止 | `touch MuseAutoApprove/data/muse-daemon.stop` | `touch data/muse-daemon.stop` | ≤2 秒退出 |
| 解除熔断 | `rm -f MuseAutoApprove/data/LOGIN_BLOCKED ...` | `rm -f data/LOGIN_BLOCKED data/login-attempts.json` | 路径迁至根目录 `data/` |
