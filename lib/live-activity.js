// Ephemeral, read-only progress for child sessions. It is a view of the current
// host turn, never task state, evidence, or a second source of truth. Only
// assistant-facing text and tool names are kept; reasoning, arguments, and
// tool outputs are deliberately not exposed to the browser.

const normalizedTail = (value, limit) => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > limit ? `…${text.slice(-(limit - 1))}` : text;
};

const idOf = (payload) => {
  const id = payload?.agent?.id || payload?.session?.id || payload?.agentId || payload?.sessionId || payload?.id;
  return typeof id === 'string' ? id : '';
};

const count = (value) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
};

export function createLiveActivity({ now = () => Date.now(), maxSessions = 120, onUsage } = {}) {
  const sessions = new Map();
  const ensure = (id, seed = {}) => {
    if (!id) return null;
    let row = sessions.get(id);
    if (!row) {
      const at = now();
      row = { phase: 'starting', text: '', tool: '', startedAt: at, updatedAt: at, usage: { inputTokens: 0, outputTokens: 0 }, ...seed };
      sessions.set(id, row);
      while (sessions.size > maxSessions) sessions.delete(sessions.keys().next().value);
    }
    return row;
  };
  const update = (id, patch, { create = false } = {}) => {
    const row = create ? ensure(id) : sessions.get(id);
    if (!row) return;
    Object.assign(row, patch, { updatedAt: now() });
  };

  function status({ agent, status: nextStatus } = {}) {
    const id = idOf({ agent });
    if (!id) return;
    if (nextStatus === 'running') {
      const row = sessions.get(id);
      if (!row) ensure(id, { phase: 'starting' });
      else update(id, { phase: row.phase === 'finishing' ? 'thinking' : row.phase });
    } else if (nextStatus === 'idle') {
      update(id, { phase: 'finishing' });
    }
  }

  // Host session events carry finalized assistant messages and tool calls.
  // They are used as a fallback and for tool labels; live deltas arrive through
  // the llm/stream waterfall below.
  function sessionEvent(session, event) {
    const id = idOf(session);
    if (!id || !event || typeof event.type !== 'string') return;
    const kind = event.type;
    if (kind === 'turn/start') {
      const existing = sessions.get(id);
      const at = now();
      if (existing) Object.assign(existing, { phase: 'thinking', text: '', tool: '', startedAt: at, updatedAt: at });
      else ensure(id, { phase: 'thinking' });
      return;
    }
    if (!sessions.has(id)) return;
    if (kind === 'step/start') {
      update(id, { phase: 'thinking', text: '', tool: '' });
      return;
    }
    if (kind === 'assistant/message') {
      const blocks = event.data?.message?.content;
      const usage = event.data?.usage;
      if (usage && typeof usage === 'object') {
        const row = sessions.get(id);
        if (row) {
          row.usage = {
            inputTokens: count(row.usage?.inputTokens) + count(usage.inputTokens),
            outputTokens: count(row.usage?.outputTokens) + count(usage.outputTokens),
          };
          row.updatedAt = now();
          if (typeof onUsage === 'function') {
            try { onUsage(id, { ...row.usage }); } catch { /* usage observers must never break events */ }
          }
        }
      }
      if (!Array.isArray(blocks)) return;
      const text = blocks.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join(' ');
      const toolBlock = blocks.find((b) => b?.type === 'tool-call' || b?.type === 'tool_use');
      const patch = {};
      if (text.trim()) patch.text = normalizedTail(text, 1800);
      if (toolBlock) { patch.phase = 'tool'; patch.tool = normalizedTail(toolBlock.name || toolBlock.toolName || '工具', 60); }
      else if (text.trim()) patch.phase = 'writing';
      if (Object.keys(patch).length) update(id, patch);
      return;
    }
    if (kind === 'tool/call') {
      const name = normalizedTail(event.data?.name || '工具', 60);
      update(id, { phase: 'tool', tool: name });
      return;
    }
    if (kind === 'tool/result') {
      update(id, { phase: 'tool-result' });
      return;
    }
    if (kind === 'turn/end') update(id, { phase: 'finishing' });
  }

  // Wrap a live model stream without changing or delaying its chunks. Hidden
  // reasoning blocks are ignored and never forwarded to the UI snapshot.
  function observe(id, stream) {
    if (!id || !sessions.has(id)) return stream;
    const row = sessions.get(id);
    if (row) Object.assign(row, { phase: 'thinking', text: '', tool: '', updatedAt: now() });
    return (async function* observed() {
      for await (const chunk of stream) {
        try {
          if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
            const current = sessions.get(id);
            if (current) {
              const joined = String(current.text || '') + chunk.text;
              Object.assign(current, { phase: 'writing', text: normalizedTail(joined, 1800), updatedAt: now() });
            }
          } else if (chunk?.type === 'tool-call-delta') {
            const current = sessions.get(id);
            if (current) Object.assign(current, { phase: 'tool', tool: normalizedTail(chunk.name || current.tool || '工具', 60), updatedAt: now() });
          }
        } catch { /* diagnostics must never interrupt the model stream */ }
        yield chunk;
      }
    })();
  }

  function tool(exec) {
    const id = idOf(exec);
    if (!id || !exec?.name || !sessions.has(id)) return;
    update(id, { phase: 'tool', tool: normalizedTail(exec.name, 60) });
  }
  function toolDone(exec) {
    const id = idOf(exec);
    if (!id || !sessions.has(id)) return;
    update(id, { phase: 'tool-result' });
  }
  function finish(payload) {
    const id = idOf(payload);
    if (id) sessions.delete(id);
  }
  function resetUsage(sessionId) {
    const item = sessions.get(sessionId);
    if (!item) return false;
    item.usage = { inputTokens: 0, outputTokens: 0 };
    item.updatedAt = now();
    return true;
  }
  function snapshot(sessionId) {
    const item = sessions.get(sessionId);
    if (!item) return null;
    return {
      phase: item.phase, text: item.text, tool: item.tool, startedAt: item.startedAt,
      updatedAt: item.updatedAt, elapsedMs: Math.max(0, now() - item.startedAt),
      usage: { inputTokens: count(item.usage?.inputTokens), outputTokens: count(item.usage?.outputTokens) },
    };
  }
  return {
    status, sessionEvent, observe, tool, toolDone, finish, resetUsage, snapshot,
    clear() { sessions.clear(); },
  };
}

export function attachLiveActivity(ctx, live, { enabled = () => true } = {}) {
  if (!ctx || typeof ctx.on !== 'function' || !live) return () => {};
  const offs = [];
  const on = (event, fn) => {
    try {
      const off = ctx.on(event, fn);
      if (typeof off === 'function') offs.push(off);
    } catch { /* older hosts can omit an optional diagnostic hook */ }
  };
  const diagnostic = (fn) => (...args) => { if (enabled()) { try { fn(...args); } catch { /* diagnostics are read-only */ } } };

  on('agent/status', diagnostic((payload) => live.status(payload)));
  on('session/event', diagnostic((session, event) => live.sessionEvent(session, event)));
  on('tools/result', diagnostic((exec) => live.toolDone(exec)));
  on('agent/created', diagnostic((payload) => { if (enabled()) live.status({ agent: payload?.agent, status: 'running' }); }));
  on('subagent/end', diagnostic((payload) => live.finish(payload)));
  on('session/disposed', diagnostic((session) => live.finish(session)));

  // A waterfall around the model call observes true text deltas without
  // delaying them. Purpose-specific one-shot calls (title, review, etc.) do
  // not belong to a child's visible work and pass through untouched.
  on('llm/stream', (options, next) => {
    const stream = next();
    if (!enabled() || !options?.sessionId || options.purpose) return stream;
    try { return live.observe(String(options.sessionId), stream); }
    catch { return stream; }
  });

  // tools/execute is a waterfall: always forward to the real call. Bookkeeping
  // happens before next() and errors are swallowed separately.
  on('tools/execute', (exec, next) => {
    if (enabled()) { try { live.tool(exec); } catch { /* diagnostics only */ } }
    return next();
  });
  return () => { for (const off of offs.splice(0)) { try { off(); } catch { /* disposed */ } } };
}
