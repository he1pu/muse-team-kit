#!/usr/bin/env node
'use strict';
/*
 * MuseClient CLI — 无浏览器操控 muse.ai（聊天、审批、权限、浏览器设置、安全存储、连接器、通道、数据控制、设备）
 */
const fs = require('fs');
const sdk = require('./index.cjs');
const { core } = sdk;

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === '--') {
      pos.push(...argv.slice(i + 1));
      break;
    }
    if (v.startsWith('--')) {
      const eq = v.indexOf('=');
      if (eq > 0) {
        flags[v.slice(2, eq)] = v.slice(eq + 1);
      } else {
        const key = v.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      pos.push(v);
    }
  }
  return { pos, flags };
}

function readStdinTrimmed() {
  return fs.readFileSync(0, 'utf8').trim();
}

function parseMethodsArg(posArgs, jsonFlag) {
  if (jsonFlag && typeof jsonFlag === 'string') return JSON.parse(jsonFlag);
  const map = {};
  for (const pair of posArgs) {
    const idx = pair.indexOf('=');
    if (idx <= 0) throw new Error(`无效权限项 "${pair}"，格式应为 key=mode（如 page.goto=allow）`);
    map[pair.slice(0, idx)] = pair.slice(idx + 1);
  }
  return map;
}

function printHelp() {
  console.log(`MuseClient CLI — 无浏览器操控 muse.ai（输出均为 JSON，支持 --data-dir <目录> 多账号隔离 与 --proxy <url> | --no-proxy）

认证与注册 / 额度 / 邀请 / 网络代理:
  auth status
  auth otp-start --email <邮箱>
  auth otp-finish (--code <6位码> | --code-stdin) [--account-id <id>] [--name "First Last" --birthday YYYY-MM-DD]
  auth register-complete --name "First Last" --birthday YYYY-MM-DD   (也可拆传 --first-name 与 --last-name)
  auth login [--email <邮箱>]
  proxy get | set <url> | clear             (写入共享 data/proxy.json，与 MuseAutoApprove 统一出口防风控)
  quota [--raw]
  invite status [--raw] | create | redeem <推荐码> [--raw]
  vm health | wake | model

聊天（主聊固定不可新建/删除；旁聊支持新建/重命名/删除）:
  chat list [--archived] [--raw]
  chat main
  chat history [--session <id|main>] [--limit 20] [--raw]
  chat new --message <内容> [--title <标题>] [--no-wait] [--timeout 120000] [--approve <decision>]
  chat send --message <内容> [--session <id|main>] [--no-wait] [--timeout 120000] [--approve <decision>]
  chat rename <session_id> --title <新标题>
  chat archive <session_id> | unarchive <session_id> | pin <session_id> | unpin <session_id>
  chat cancel [--session <id|main>]
  chat delete <session_id> --confirm

审批（已跑 MuseAutoApprove 时默认无需手动介入）:
  approval list | detail <id> | history [--cursor <c>]
  approval decide <id> <decision> [--scope destination_domain] [--credential-id <cid>] [--reason <说明>]

权限设置:
  permissions get | inventory | active
  permissions set-default <connector|network> <auto_allow|always_ask>
  permissions set-protocol <ssh|email_smtp|email_mailbox|databases|ftp|dns_external|other_tcp|other_udp|all> <ask|deny>
  permissions reset --confirm

浏览器设置:
  browser get
  browser set <key=mode>...   (例: browser set page.goto=allow page.download=allow)
  browser reset --confirm
  browser clear-cookies --confirm

安全存储（Vault）:
  vault list [--limit 50] [--cursor <c>]
  vault detail <id>
  vault add --url <url> [--username <用户名>] [--password <密码> | --password-stdin] [--label <名称>]
  vault update <id> --url <url> [--username <用户名>] [--password <密码> | --password-stdin] [--label <名称>]
  vault permission <id> <ask|allow|allow_for_origin|deny>
  vault delete <id> --confirm
  vault fulfill-card --approval-id <id> (--credential-id <cid> | --url <url> [--username <u>] [--password <p> | --password-stdin])

连接器 / 消息通道 / 数据控制 / 设备:
  connectors list [--state connected|disconnected] [--search <关键词>] [--raw]
  connectors detail <id> | permissions <id> | accounts <id>
  connectors set-permissions <id> <key=mode>...
  connectors connect <id> | reconnect <id> | disconnect <id> --confirm
  channels status | link --json '<json>' | unlink --json '<json>' --confirm
  data training-get | training-set <on|off> | export --out <file.zip>
  devices list | rename <node_id> --name <名称> | unpair <node_id> --confirm
  rpc <method> [--json '<params>']`);
}

async function runCommand(argv) {
  const { pos, flags } = parseArgs(argv);
  const [group, action, ...rest] = pos;
  if (!group || group === 'help' || flags.help) {
    printHelp();
    return null;
  }

  const connOpts = {};
  if (flags['data-dir']) connOpts.dataDir = String(flags['data-dir']);
  if (flags['vm-id']) connOpts.vmId = String(flags['vm-id']);
  if (flags.proxy === true || flags.proxy === '') {
    throw new Error('--proxy 需要指定代理地址（如 http://127.0.0.1:7890）');
  }
  if (flags['no-proxy']) connOpts.noProxy = true;
  else if (typeof flags.proxy === 'string') connOpts.proxy = flags.proxy.trim();

  // ---- 不需要 WebSocket 的本地/HTTP 命令 ----
  if (group === 'proxy') {
    if (!action || action === 'get' || action === 'status') {
      const eff = core.resolveProxy(connOpts);
      const fileCfg = core.readProxyConfig(connOpts);
      const rawEnv = (process.env.MUSE_PROXY || '').trim();
      return {
        proxy: eff.masked || 'direct',
        source: eff.source,
        config_path: eff.configPath,
        file_proxy: fileCfg.masked || null,
        env_proxy: rawEnv ? (/^(direct|none)$/i.test(rawEnv) ? 'direct' : core.maskProxyUrl(core.normalizeProxyUrl(rawEnv))) : null,
        shared_with_auto_approve: true,
      };
    }
    if (action === 'set') {
      const url = typeof flags.url === 'string' ? flags.url : rest[0];
      if (!url || typeof url !== 'string') throw new Error('请指定代理地址（如: proxy set http://127.0.0.1:7890）');
      const saved = core.setProxyConfig(url, connOpts);
      const eff = core.resolveProxy(connOpts);
      const out = {
        ok: true,
        config_path: saved.path,
        file_proxy: saved.masked,
        effective_proxy: eff.masked || 'direct',
        effective_source: eff.source,
        shared_with_auto_approve: true,
        note: '已写入账号共享 proxy.json；同一 data 目录下的 MuseClient 与 MuseAutoApprove（<=2秒自动重连）将统一走该代理',
      };
      if (eff.source === 'env') {
        out.warning = `当前环境变量 MUSE_PROXY 正在覆盖共享配置文件 (${saved.path})`;
      }
      return out;
    }
    if (action === 'clear' || action === 'off' || action === 'direct') {
      const cleared = core.clearProxyConfig(connOpts);
      const eff = core.resolveProxy(connOpts);
      const out = {
        ok: true,
        removed: cleared.removed,
        config_path: cleared.path,
        effective_proxy: eff.masked || 'direct',
        effective_source: eff.source,
        shared_with_auto_approve: true,
      };
      if (eff.source === 'env') {
        out.warning = '已清除共享配置，但当前环境变量 MUSE_PROXY 仍生效';
      }
      return out;
    }
    throw new Error('未知 proxy 子命令: ' + action + '（支持 get / set <url> / clear）');
  }

  if (group === 'auth') {
    if (action === 'status') {
      const st = core.sessionStatus(connOpts);
      const px = core.resolveProxy(connOpts);
      return {
        ...st,
        proxy: px.masked || 'direct',
        proxy_source: px.source,
        summary: st.session && !st.expired ? core.daysText(st) : 'no active session',
      };
    }
    if (action === 'otp-start') {
      return await core.startOtpLogin({ ...connOpts, email: flags.email, region: flags.region });
    }
    if (action === 'otp-finish' || action === 'register-complete') {
      let code = flags.code ? String(flags.code) : (process.env.MUSE_OTP || '');
      if (flags['code-stdin'] && !code) code = readStdinTrimmed();
      return await core.finishOtpLogin({
        ...connOpts,
        code,
        accountId: flags['account-id'] || '',
        name: flags.name || '',
        firstName: flags['first-name'] || '',
        lastName: flags['last-name'] || '',
        birthday: flags.birthday || '',
      });
    }
    if (action === 'login') {
      return await core.login({ ...connOpts, email: flags.email, region: flags.region });
    }
    throw new Error('未知 auth 子命令: ' + action);
  }

  if (group === 'quota' || group === 'usage') {
    return await sdk.quota.getQuota({ ...connOpts, raw: Boolean(flags.raw), includeAgreement: Boolean(flags['include-agreement']) });
  }

  if (group === 'invite' || group === 'referral') {
    if (!action || action === 'status') return await sdk.invite.getInviteStatus({ ...connOpts, raw: Boolean(flags.raw) });
    if (action === 'create') return await sdk.invite.createInviteCode(connOpts);
    if (action === 'redeem') return await sdk.invite.redeemInviteCode(rest[0] || flags.code, { ...connOpts, raw: Boolean(flags.raw), linkInvite: flags['link-invite'] });
    throw new Error('未知 invite 子命令: ' + action);
  }

  if (group === 'vm' && action === 'wake') {
    return await core.wakeVm(connOpts);
  }

  // ---- 需要 Noise WebSocket 连接的命令 ----
  return await core.withConnection(connOpts, async (conn) => {
    if (group === 'vm') {
      if (action === 'health') {
        const h = await conn.call('vm.health', {});
        if (flags.raw) return h;
        return {
          vm: conn.vm,
          all_healthy: h.all_healthy,
          active_turn_count: h.active_turn_count,
          build: h.build && { version: h.build.version, git_sha: h.build.git_sha, build_time: h.build.build_time },
          agent_toolpath: h.agent_toolpath,
        };
      }
      if (action === 'model') return await conn.call('model.get', {});
      throw new Error('未知 vm 子命令: ' + action);
    }

    if (group === 'chat') {
      if (action === 'list') return await sdk.chat.listSessions(conn, { archived: Boolean(flags.archived), raw: Boolean(flags.raw), limit: flags.limit ? Number(flags.limit) : undefined });
      if (action === 'main') return await sdk.chat.getMainSession(conn);
      if (action === 'history') return await sdk.chat.history(conn, { sessionId: flags.session || rest[0], limit: flags.limit ? Number(flags.limit) : 20, raw: Boolean(flags.raw) });
      if (action === 'new' || action === 'send') {
        const message = flags.message ? String(flags.message) : (flags['message-stdin'] ? readStdinTrimmed() : rest.join(' '));
        const common = {
          message,
          wait: !flags['no-wait'],
          timeoutMs: flags.timeout ? Number(flags.timeout) : undefined,
          approvalMode: flags.approve ? 'auto' : 'observe',
          approveDecision: typeof flags.approve === 'string' ? flags.approve : 'allow_once',
          approveScope: typeof flags.scope === 'string' ? flags.scope : 'destination_domain',
          stopOnCredentialCard: !flags['wait-credential-card'],
        };
        if (action === 'new') return await sdk.chat.createSideChat(conn, { ...common, title: flags.title });
        return await sdk.chat.sendMessage(conn, { ...common, sessionId: flags.session || 'main' });
      }
      if (action === 'rename') return await sdk.chat.renameSession(conn, rest[0] || flags.session, flags.title || rest[1]);
      if (action === 'archive') return await sdk.chat.archiveSession(conn, rest[0] || flags.session, true);
      if (action === 'unarchive') return await sdk.chat.archiveSession(conn, rest[0] || flags.session, false);
      if (action === 'pin') return await sdk.chat.pinSession(conn, rest[0] || flags.session, true);
      if (action === 'unpin') return await sdk.chat.pinSession(conn, rest[0] || flags.session, false);
      if (action === 'cancel') return await sdk.chat.cancelRun(conn, flags.session || rest[0]);
      if (action === 'delete') return await sdk.chat.deleteSession(conn, rest[0] || flags.session, { confirm: Boolean(flags.confirm) });
      throw new Error('未知 chat 子命令: ' + action);
    }

    if (group === 'approval') {
      if (action === 'list') return await sdk.approvals.listApprovals(conn);
      if (action === 'detail') return await sdk.approvals.getApproval(conn, rest[0]);
      if (action === 'history') return await sdk.approvals.approvalHistory(conn, { cursor: flags.cursor, limit: flags.limit ? Number(flags.limit) : undefined });
      if (action === 'decide') {
        return await sdk.approvals.decideApproval(conn, {
          approvalId: rest[0],
          decision: rest[1],
          scope: flags.scope,
          credentialId: flags['credential-id'],
          reason: flags.reason,
        });
      }
      throw new Error('未知 approval 子命令: ' + action);
    }

    if (group === 'permissions') {
      if (action === 'get') return await sdk.permissions.getSettings(conn);
      if (action === 'inventory') return await sdk.permissions.getInventory(conn);
      if (action === 'active') return await sdk.permissions.getActivePermissions(conn, { limit: flags.limit ? Number(flags.limit) : undefined });
      if (action === 'set-default') return await sdk.permissions.setDefault(conn, { surface: rest[0], mode: rest[1], reason: flags.reason });
      if (action === 'set-protocol') return await sdk.permissions.setProtocol(conn, { key: rest[0], mode: rest[1], reason: flags.reason });
      if (action === 'reset') return await sdk.permissions.resetPermissions(conn, { confirm: Boolean(flags.confirm), reason: flags.reason });
      throw new Error('未知 permissions 子命令: ' + action);
    }

    if (group === 'browser') {
      if (action === 'get') return await sdk.browser.getBrowserPermissions(conn);
      if (action === 'set') return await sdk.browser.setBrowserPermissions(conn, parseMethodsArg(rest, flags.json));
      if (action === 'reset') return await sdk.browser.resetBrowserPermissions(conn, { confirm: Boolean(flags.confirm), reason: flags.reason });
      if (action === 'clear-cookies') return await sdk.browser.clearBrowserCookies(conn, { confirm: Boolean(flags.confirm) });
      throw new Error('未知 browser 子命令: ' + action);
    }

    if (group === 'vault') {
      const readPw = () => (flags['password-stdin'] ? readStdinTrimmed() : flags.password);
      if (action === 'list') return await sdk.vault.listCredentials(conn, { limit: flags.limit ? Number(flags.limit) : 50, cursor: flags.cursor });
      if (action === 'detail') return await sdk.vault.getCredential(conn, rest[0]);
      if (action === 'add') {
        return await sdk.vault.addCredential(conn, {
          url: flags.url,
          username: flags.username,
          password: readPw(),
          label: flags.label,
          authMethod: flags['auth-method'],
        });
      }
      if (action === 'update') {
        return await sdk.vault.updateCredential(conn, {
          id: rest[0],
          url: flags.url,
          username: flags.username,
          password: readPw(),
          label: flags.label,
          authMethod: flags['auth-method'],
        });
      }
      if (action === 'permission') return await sdk.vault.setCredentialPermission(conn, { id: rest[0], permission: rest[1] });
      if (action === 'delete') return await sdk.vault.deleteCredential(conn, rest[0], { confirm: Boolean(flags.confirm) });
      if (action === 'fulfill-card') {
        return await sdk.vault.fulfillCredentialCard(conn, {
          approvalId: flags['approval-id'] || rest[0],
          credentialId: flags['credential-id'],
          url: flags.url,
          username: flags.username,
          password: readPw(),
          label: flags.label,
          authMethod: flags['auth-method'],
          decision: flags.decision || 'allow_once',
        });
      }
      throw new Error('未知 vault 子命令: ' + action);
    }

    if (group === 'connectors') {
      if (action === 'list') return await sdk.connectors.listConnectors(conn, { state: flags.state, search: flags.search, raw: Boolean(flags.raw) });
      if (action === 'detail') return await sdk.connectors.getConnector(conn, rest[0]);
      if (action === 'permissions') return await sdk.connectors.getConnectorPermissions(conn, rest[0]);
      if (action === 'set-permissions') return await sdk.connectors.setConnectorPermissions(conn, rest[0], parseMethodsArg(rest.slice(1), flags.json));
      if (action === 'accounts') return await sdk.connectors.getConnectorAccounts(conn, rest[0]);
      if (action === 'connect') return await sdk.connectors.connectConnector(conn, rest[0], { sessionId: flags.session });
      if (action === 'reconnect') return await sdk.connectors.reconnectConnector(conn, rest[0], { sessionId: flags.session });
      if (action === 'disconnect') return await sdk.connectors.disconnectConnector(conn, rest[0], { confirm: Boolean(flags.confirm) });
      throw new Error('未知 connectors 子命令: ' + action);
    }

    if (group === 'channels') {
      if (action === 'status') return await sdk.channels.getChannelsStatus(conn);
      if (action === 'link') return await sdk.channels.linkChannel(conn, flags.json ? JSON.parse(String(flags.json)) : {});
      if (action === 'unlink') return await sdk.channels.unlinkChannel(conn, flags.json ? JSON.parse(String(flags.json)) : {}, { confirm: Boolean(flags.confirm) });
      throw new Error('未知 channels 子命令: ' + action);
    }

    if (group === 'data') {
      if (action === 'training-get') return await sdk.dataControls.getTrainingOptIn(conn);
      if (action === 'training-set') {
        const raw = String(rest[0] || '').toLowerCase();
        if (raw !== 'on' && raw !== 'off' && raw !== 'true' && raw !== 'false') {
          throw new Error('请指定 on 或 off');
        }
        return await sdk.dataControls.setTrainingOptIn(conn, raw === 'on' || raw === 'true');
      }
      if (action === 'export') return await sdk.dataControls.exportData(conn, { outputPath: flags.out || rest[0] });
      throw new Error('未知 data 子命令: ' + action);
    }

    if (group === 'devices') {
      if (action === 'list') return await sdk.devices.listDevices(conn);
      if (action === 'rename') return await sdk.devices.renameDevice(conn, { nodeId: rest[0], name: flags.name || rest[1] });
      if (action === 'unpair') return await sdk.devices.unpairDevice(conn, { ...connOpts, nodeId: rest[0], confirm: Boolean(flags.confirm) });
      throw new Error('未知 devices 子命令: ' + action);
    }

    if (group === 'rpc') {
      const method = action;
      if (!method) throw new Error('missing rpc method');
      const params = flags.json ? JSON.parse(String(flags.json)) : (rest[0] ? JSON.parse(rest[0]) : {});
      return await conn.call(method, params);
    }

    throw new Error('未知命令组: ' + group + '（运行 --help 查看帮助）');
  });
}

if (require.main === module) {
  runCommand(process.argv.slice(2))
    .then((res) => {
      if (res !== null && res !== undefined) console.log(JSON.stringify(res, null, 2));
    })
    .catch((e) => {
      console.error(JSON.stringify({ ok: false, error: e.message, code: e.code || null }));
      process.exit(e.code === 'NO_CREDENTIALS' || e.code === 'NO_EMAIL' ? 2 : 1);
    });
}

module.exports = { runCommand, parseArgs };
