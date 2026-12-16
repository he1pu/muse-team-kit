---
name: muse-update
description: "一键升级与更新 muse-team-kit（MuseAutoApprove / MuseClient / muse-core）：自动识别当前环境是旧版 v1（MuseAutoApprove/work/ 与 MuseAutoApprove/data/）还是新版 v2.x，旧版平滑迁移登录会话与策略到共享 data/ 并切换为被动事件推送守护，新版直接拉最新代码、更新公共底座依赖、运行全量离线自测并重启守护进程。触发词：更新、升级、update.md、迁移。"
version: 2.1.0
license: MIT
---

# muse-team-kit 升级与更新指南（可直接发给 AI 执行）

> **一份文件通吃两种场景**：
> - **旧版 v1 → 新版 v2 升级迁移**（旧版代码在 `MuseAutoApprove/work/`、会话在 `MuseAutoApprove/data/`）；
> - **新版 v2.x 日常更新**（已采用 `muse-core/` + `MuseAutoApprove/` + `MuseClient/` + 根目录共享 `data/` 架构）。
>
> 直接把本文件（或链接）发给 AI，它会先探测当前版本，**全程保留原有登录会话与策略配置**，安全完成升级与验收。

---

## 给 AI 的执行指令

请按顺序执行以下 6 步（每步实测后再继续，**严禁使用 `git clean -xdf` 或删除用户已有会话与凭据文件**）：

### 步骤 1：自动探测仓库路径并识别当前版本（v1 / v2）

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

# 检查当前守护运行方式与已部署模块
pgrep -fa "[m]use-daemon.cjs" || true
systemctl is-active muse-auto-approve 2>/dev/null || true
```

### 步骤 2：优雅停止正在运行的守护进程（若仅装了 `MuseClient` 可跳过）

```bash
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
  for f in cookies.json credentials.json muse-config.json policy.json token-last.json LOGIN_BLOCKED login-attempts.json; do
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
git pull --ff-only

# 运行时依赖统一安装在 muse-core/（若尚未自动审批，首次装包弹 npmjs.org 审批请提醒用户点一次允许）
npm --prefix "$REPO/muse-core" install --no-audit --no-fund

# 按已存在的模块执行离线自测
npm --prefix "$REPO/muse-core" test
[ -d "$REPO/MuseAutoApprove" ] && npm --prefix "$REPO/MuseAutoApprove" test
[ -d "$REPO/MuseClient" ] && npm --prefix "$REPO/MuseClient" test
```

### 步骤 5：重启新版 `MuseAutoApprove`（仅在原先运行或已安装自动审批时执行）

先清除停止标记并做本地体检：

```bash
cd "$REPO"
rm -f "$REPO/data/muse-daemon.stop"
node MuseAutoApprove/muse-daemon.cjs --check
# 期望输出「模式: 被动事件推送驱动」且「结论: 可以启动」（退出码 0）
```

* **若原环境使用 `systemd`**：更新 `/etc/systemd/system/muse-auto-approve.service`（新版为被动事件推送驱动，不再需要 `--loop 10000`；注：即使旧配置仍带 `--loop 10000` 也会被新版向后兼容地静默忽略，不会报错）：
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

---

## 新旧命令与兼容性速查

| 用途 | 旧版（v1） | 新版（v2.1+） | 兼容性说明 |
| --- | --- | --- | --- |
| 安装/更新依赖 | `cd MuseAutoApprove && npm install` | `npm --prefix muse-core install` | 依赖统一收口至 `muse-core/` |
| 邮箱 OTP 发码 | `node MuseAutoApprove/work/login-lib.cjs --otp-start ...` | `node muse-core/lib/auth.cjs --otp-start ...`（或 `MuseClient/muse-cli.cjs auth otp-start`） | 会话统一落盘至 `data/cookies.json` |
| 邮箱 OTP 填码 | `node MuseAutoApprove/work/login-lib.cjs --otp-finish --code-stdin` | `node muse-core/lib/auth.cjs --otp-finish --code-stdin` | 同上 |
| 启动自动审批 | `node MuseAutoApprove/muse-daemon.cjs --loop 10000 ...` | `node MuseAutoApprove/muse-daemon.cjs --always --fallback-once` | **v2.1 已改为被动事件推送驱动（零高频轮询）；旧 `--loop <ms>` 参数仍向后兼容、静默忽略不报错** |
| 热切策略 | `node MuseAutoApprove/work/policy.cjs set ...` | `node MuseAutoApprove/lib/policy.cjs set ...` | 生效速度由 ≤10 秒提升至 ≤2 秒 |
| 手动查审批 | `node MuseAutoApprove/work/muse-rpc.cjs list` | `node MuseClient/muse-cli.cjs approval list` | 需同时部署 `MuseClient/` |
| 优雅停止 | `touch MuseAutoApprove/data/muse-daemon.stop` | `touch data/muse-daemon.stop` | ≤2 秒退出 |
| 解除熔断 | `rm -f MuseAutoApprove/data/LOGIN_BLOCKED ...` | `rm -f data/LOGIN_BLOCKED data/login-attempts.json` | 路径迁至根目录 `data/` |
