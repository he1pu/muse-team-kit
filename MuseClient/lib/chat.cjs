'use strict';
/*
 * 聊天与会话管理（主聊固定不可新建/删除；旁聊支持新建、重命名、归档、置顶、删除、发消息与流式等待）
 *
 * 与 MuseAutoApprove 的协同原则：
 *   - approvalMode 默认 'observe'：遇到普通权限审批只观测并等待外部自动审批放行，绝不抢单冲突；
 *   - 仅当调用方显式指定 approvalMode='auto'（CLI: --approve <decision>）时才主动审批普通外联单；
 *   - 安全存储凭据捕获卡片（credential_capture）始终单独识别，不盲批，必要时立刻返回给主控处理。
 */
const crypto = require('crypto');
const { extractPendingApprovals, classifyApproval, decideApproval } = require('./approvals.cjs');

function summarizeSession(s) {
  return {
    session_id: s.session_id,
    kind: s.is_primary ? 'main' : 'side',
    is_primary: Boolean(s.is_primary),
    is_thread: Boolean(s.is_thread),
    title: s.title || null,
    status: s.status || null,
    archived: Boolean(s.archived),
    pinned: Boolean(s.pinned),
    unread_count: s.unread_count || 0,
    snippet: s.snippet || '',
    created_at_ms: s.created_at_ms || null,
    updated_at_ms: s.updated_at_ms || null,
  };
}

async function listSessions(conn, opts = {}) {
  const params = {};
  if (opts.archived) params.view = 'archived';
  if (opts.limit) params.limit = opts.limit;
  if (opts.cursor) params.cursor = opts.cursor;
  const res = await conn.call('sessions.list', params);
  const rawList = (res && Array.isArray(res.sessions)) ? res.sessions : [];
  const sessions = opts.raw ? rawList : rawList.map(summarizeSession);
  const main = sessions.find(s => s.is_primary) || null;
  const sides = sessions.filter(s => !s.is_primary);
  return { main, sides, sessions };
}

async function getMainSession(conn) {
  const { main } = await listSessions(conn);
  if (!main) throw new Error('未找到主聊会话（sessions.list 无 is_primary 会话）');
  return main;
}

async function getSession(conn, sessionId) {
  if (!sessionId) throw new Error('missing sessionId');
  return await conn.call('sessions.get', { id: sessionId });
}

function summarizeHistoryEvent(ev) {
  const p = (ev && ev.payload) || {};
  const text = ev.display_text || p.display_text || p.text || (p.data && p.data.fallback_text) || '';
  return {
    event_name: ev.event_name || null,
    role: ev.role || p.role || null,
    message_id: ev.message_id || p.message_id || null,
    text,
    occurred_at_ms: ev.occurred_at_ms || null,
  };
}

async function history(conn, opts = {}) {
  const params = { limit: opts.limit || 20 };
  if (opts.sessionId && opts.sessionId !== 'main') params.session_id = opts.sessionId;
  if (opts.transcriptMode) params.transcript_mode = opts.transcriptMode;
  const res = await conn.call('chat.history', params);
  if (opts.raw) return res;
  const events = (res && Array.isArray(res.chat_events)) ? res.chat_events : [];
  return {
    session_id: opts.sessionId || 'main',
    has_more: Boolean(res && res.has_more),
    messages: events.map(summarizeHistoryEvent),
  };
}

async function renameSession(conn, sessionId, title) {
  if (!sessionId) throw new Error('missing sessionId');
  if (!title || !String(title).trim()) throw new Error('missing title');
  return await conn.call('session.rename', { session_id: sessionId, title: String(title).trim() });
}

async function archiveSession(conn, sessionId, archived = true) {
  if (!sessionId) throw new Error('missing sessionId');
  return await conn.call(archived ? 'session.archive' : 'session.unarchive', { session_id: sessionId });
}

async function pinSession(conn, sessionId, pinned = true) {
  if (!sessionId) throw new Error('missing sessionId');
  return await conn.call(pinned ? 'session.pin' : 'session.unpin', { session_id: sessionId });
}

async function deleteSession(conn, sessionId, opts = {}) {
  if (!sessionId) throw new Error('missing sessionId');
  if (!opts.confirm) throw new Error('删除聊天属于高危不可逆操作，请显式传入 confirm=true（CLI: --confirm）');
  const main = await getMainSession(conn).catch(() => null);
  if (main && main.session_id === sessionId) {
    throw new Error('主聊是固定会话，不支持删除');
  }
  return await conn.call('session.delete', { method: '/api/session/delete', session_id: sessionId });
}

async function cancelRun(conn, sessionId) {
  const params = {};
  if (sessionId && sessionId !== 'main') params.session_id = sessionId;
  return await conn.call('chat.cancel', params);
}

function extractEventSessionId(evt) {
  const p = (evt && evt.payload) || evt || {};
  return p.session_id || (p.session && p.session.session_id) || (p.chat_context && p.chat_context.chat_id) || '';
}

function extractAssistantText(evt) {
  const p = (evt && evt.payload) || evt || {};
  return p.display_text || p.text || p.content || '';
}

async function sendMessage(conn, opts = {}) {
  const message = String(opts.message || '').trim();
  if (!message) throw new Error('missing message');

  const isMain = !opts.sessionId || opts.sessionId === 'main';
  let targetSessionId = isMain ? null : opts.sessionId;
  if (isMain) {
    const main = await getMainSession(conn).catch(() => null);
    if (main) targetSessionId = main.session_id;
  }

  const wait = opts.wait !== false;
  const payload = { message };
  if (!isMain && targetSessionId) payload.session_id = targetSessionId;
  if (opts.hiddenPrompt) payload.hidden_prompt = opts.hiddenPrompt;
  if (opts.inReplyTo) payload.in_reply_to = opts.inReplyTo;
  if (opts.timezone) payload.timezone = opts.timezone;

  if (!wait) {
    const sent = await conn.call('chat.stream', payload);
    return {
      session_id: (sent && sent.session_id) || targetSessionId,
      message_id: sent && sent.message_id,
      is_thread: Boolean(sent && sent.is_thread),
      status: 'sent',
    };
  }

  const approvalMode = opts.approvalMode || 'observe';
  const approveDecision = opts.approveDecision || 'allow_once';
  const approveScope = opts.approveScope || 'destination_domain';
  const timeoutMs = opts.timeoutMs ?? 120000;
  const stopOnCredentialCard = opts.stopOnCredentialCard !== false;

  const observedApprovals = new Map();
  const decidedByClient = new Set();
  const pendingCredentialCards = new Map();
  const toolEvents = [];
  let streamedText = '';
  let finalText = '';
  let sawRunning = false;
  let sentMessageId = null;

  let settleDone;
  const completedPromise = new Promise(r => { settleDone = r; });

  const handleApprovalSnapshot = (snapPayload) => {
    const pending = extractPendingApprovals(snapPayload);
    const activeIds = new Set(pending.map(p => p.approval_id));
    for (const oldId of [...pendingCredentialCards.keys()]) {
      if (!activeIds.has(oldId)) pendingCredentialCards.delete(oldId);
    }
    for (const item of pending) {
      const cat = classifyApproval(item);
      const record = { ...item, category: cat };
      const isNew = !observedApprovals.has(item.approval_id);
      observedApprovals.set(item.approval_id, record);
      if (isNew && opts.onApproval) opts.onApproval(record);

      if (cat === 'credential_capture') {
        pendingCredentialCards.set(item.approval_id, record);
        if (stopOnCredentialCard) {
          settleDone({ status: 'credential_card_required' });
        }
        continue;
      }

      if (approvalMode === 'auto' && !decidedByClient.has(item.approval_id)) {
        decidedByClient.add(item.approval_id);
        decideApproval(conn, {
          approvalId: item.approval_id,
          decision: approveDecision,
          scope: approveScope,
        }).catch(() => {});
      }
    }
  };

  const isNewSideChat = Boolean(opts.isNewSideChat);
  let sub = null;

  const onSubEvent = (evt) => {
    if (opts.onEvent) opts.onEvent(evt);
    const name = evt.event || evt.type || '';
    const p = evt.payload || evt || {};

    if (name === 'approvals.snapshot') {
      handleApprovalSnapshot(p);
      return;
    }

    const evtSid = extractEventSessionId(evt);
    if (targetSessionId && evtSid && evtSid !== targetSessionId) return;

    if (name === 'delta.text_append') {
      const chunk = p.text || p.delta || p.chunk || '';
      if (chunk) {
        streamedText += chunk;
        if (opts.onDelta) opts.onDelta(chunk);
      }
    } else if (name === 'delta.tool_start' || name === 'delta.tool_done' || name === 'delta.presentation') {
      sawRunning = true;
      toolEvents.push({ event: name, data: p });
    } else if (name === 'message.assistant' || name === 'delta.message_done') {
      // 多步工具调用期间可能出现多次中间 delta.message_done，只记录文本，等真正的 task.status=completed 才结束整轮
      const txt = extractAssistantText(evt);
      if (txt) finalText = txt;
    } else if (name === 'task.status') {
      if (p.status === 'running') {
        sawRunning = true;
      } else if (p.status === 'completed' || p.status === 'failed' || p.status === 'cancelled') {
        if (sawRunning || streamedText || finalText) {
          settleDone({ status: p.status });
        } else if (isNewSideChat && targetSessionId) {
          // 极少数超快回复可能在 subscribe 建立前已完成：核对一次 history 确认是否已有助手消息
          history(conn, { sessionId: targetSessionId, limit: 5 }).then((h) => {
            const hasReply = (h.messages || []).some(m => m.event_name === 'message.assistant' || m.role === 'assistant');
            if (hasReply) settleDone({ status: p.status });
          }).catch(() => {});
        }
      }
    } else if (name === 'sessions.updated' && p.session) {
      if (p.session.status === 'running') {
        sawRunning = true;
      } else if (p.session.status === 'completed' && sawRunning) {
        if (p.session.snippet && p.session.snippet !== message) {
          finalText = finalText || p.session.snippet;
        }
        settleDone({ status: 'completed' });
      }
    }
  };

  let outcome;
  let waitTimer = null;
  try {
    const subParams = !isMain && targetSessionId ? { session_id: targetSessionId } : {};
    if (isNewSideChat) {
      // 新旁聊需先发首条 chat.stream 在服务端建会话，随后立刻订阅该旁聊事件流
      const sent = await conn.call('chat.stream', payload);
      sentMessageId = sent && sent.message_id;
      if (!targetSessionId && sent && sent.session_id) targetSessionId = sent.session_id;
      sub = conn.openStream('chat.subscribe', { session_id: targetSessionId }, onSubEvent, { ackOnResponseMeta: true });
      await sub.ack;
    } else {
      // 已有会话（主聊/既有旁聊）：先订阅该会话事件流再发消息，避免漏帧
      sub = conn.openStream('chat.subscribe', subParams, onSubEvent, { ackOnResponseMeta: true });
      await sub.ack;
      const sent = await conn.call('chat.stream', payload);
      sentMessageId = sent && sent.message_id;
      if (!targetSessionId && sent && sent.session_id) targetSessionId = sent.session_id;
    }

    outcome = await Promise.race([
      completedPromise,
      new Promise(r => { waitTimer = setTimeout(() => r({ status: 'timeout' }), timeoutMs); }),
    ]);
  } finally {
    if (waitTimer) clearTimeout(waitTimer);
    if (sub) sub.stop();
  }

  // 若流式通道只推了 sessions.updated 而未推完整正文，从 chat.history 读取最后一条助手回复
  let reply = finalText || streamedText;
  if (targetSessionId && (!reply || outcome.status === 'completed')) {
    try {
      const h = await history(conn, { sessionId: isMain ? 'main' : targetSessionId, limit: 10 });
      const lastAssistant = [...h.messages].reverse().find(m => m.event_name === 'message.assistant' || m.role === 'assistant');
      if (lastAssistant && lastAssistant.text) reply = lastAssistant.text;
    } catch {}
  }

  // 附带最新挂起的审批快照，方便调用方判断是否有未批卡片
  let pendingNow = [];
  try {
    const snap = await conn.call('egress.approvals', {});
    pendingNow = extractPendingApprovals(snap).map(x => ({ ...x, category: classifyApproval(x) }));
  } catch {}

  return {
    session_id: targetSessionId,
    message_id: sentMessageId,
    status: outcome.status,
    reply,
    tool_events: toolEvents,
    observed_approvals: [...observedApprovals.values()],
    pending_approvals: pendingNow.filter(x => x.category === 'egress'),
    pending_credential_cards: pendingNow.filter(x => x.category === 'credential_capture'),
  };
}

async function createSideChat(conn, opts = {}) {
  const sessionId = crypto.randomUUID();
  const result = await sendMessage(conn, { ...opts, sessionId, isNewSideChat: true });
  let renamed = null;
  if (opts.title && String(opts.title).trim()) {
    renamed = await renameSession(conn, sessionId, opts.title);
  }
  return {
    ...result,
    session_id: sessionId,
    kind: 'side',
    title: (renamed && renamed.title) || opts.title || null,
  };
}

module.exports = {
  listSessions,
  getMainSession,
  getSession,
  history,
  createSideChat,
  renameSession,
  archiveSession,
  pinSession,
  deleteSession,
  cancelRun,
  sendMessage,
};
