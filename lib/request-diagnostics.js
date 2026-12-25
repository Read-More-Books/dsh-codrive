// In-memory, read-only diagnostics for model requests observed through the
// host's llm/stream waterfall. Token counts come from adapter usage chunks;
// context composition is a character-based estimate over the exact request
// messages/system/tools the host handed to the adapter.

const CATEGORIES = Object.freeze(['fixed', 'history', 'ledger', 'files']);
const FILE_TOOL_RE = /(read|file|glob|grep|cat|ls|view|edit|write|patch|bash|shell|exec)/i;

function count(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function blockText(block) {
  if (!block) return '';
  if (typeof block === 'string') return block;
  if (typeof block !== 'object') return '';
  if (typeof block.text === 'string') return block.text;
  if (Array.isArray(block.content)) return block.content.map(blockText).join('\n');
  if (block.type === 'tool-call') return `${block.name || ''} ${block.arguments || ''}`;
  if (block.type === 'file' || block.type === 'image') return JSON.stringify(block.attachment || '');
  return '';
}

function messageText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(blockText).join('\n');
  return '';
}

const LEDGER_MARKERS = /(共驾台 · 共享简报|活设计文档|原话编号|用户新原话|主会话路由|复用原员工承接|用户最新指示|验收通过|逐项验收|任务切片|原话流水账)/;
const FIXED_MARKERS = /^(?:Current runtime context\.|【共驾台)/;

/** Classify one request's message/system/tool bytes into four budget buckets. */
export function analyzeRequestOptions(options = {}) {
  const chars = { fixed: 0, history: 0, ledger: 0, files: 0 };
  const system = typeof options.system === 'string' ? options.system : '';
  chars.fixed += system.length;
  if (Array.isArray(options.tools)) {
    try { chars.fixed += JSON.stringify(options.tools).length; } catch { /* ignore */ }
  }
  const messages = Array.isArray(options.messages) ? options.messages : [];
  const callNames = new Map();
  for (const message of messages) {
    const content = Array.isArray(message?.content) ? message.content : [];
    for (const block of content) {
      if (block && block.type === 'tool-call' && block.id) {
        callNames.set(block.id, String(block.name || ''));
      }
    }
  }
  let historyMessages = 0;
  let toolResults = 0;
  let pluginMessages = 0;
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const role = message.role;
    const text = messageText(message);
    const size = text.length;
    if (role === 'system' || role === 'developer') {
      chars.fixed += size;
      continue;
    }
    if (role === 'tool') {
      toolResults += 1;
      const callId = message.toolCallId || message.source?.callId;
      const toolName = callNames.get(callId) || '';
      if (toolName.startsWith('codrive_') || LEDGER_MARKERS.test(text)) {
        chars.ledger += size;
      } else if (FILE_TOOL_RE.test(toolName)) {
        chars.files += size;
      } else {
        chars.history += size;
      }
      continue;
    }
    if (role === 'assistant') {
      chars.history += size;
      continue;
    }
    // user messages
    if (LEDGER_MARKERS.test(text)) {
      chars.ledger += size;
      pluginMessages += 1;
    } else if (FIXED_MARKERS.test(text) || message.source?.kind === 'system-prompt' || message.source?.kind === 'plugin') {
      chars.fixed += size;
      pluginMessages += 1;
    } else {
      chars.history += size;
      historyMessages += 1;
    }
  }
  const totalChars = CATEGORIES.reduce((sum, key) => sum + chars[key], 0);
  const shares = {};
  for (const key of CATEGORIES) shares[key] = totalChars > 0 ? +(chars[key] / totalChars).toFixed(3) : 0;
  return {
    chars,
    totalChars,
    shares,
    counts: { messages: messages.length, historyMessages, toolResults, pluginMessages },
  };
}

export function createRequestDiagnostics({ now = () => Date.now(), maxEntries = 200 } = {}) {
  const entries = [];
  const active = new Map();
  let nextId = 0;

  function pushEntry(entry) {
    entries.push(entry);
    while (entries.length > maxEntries) entries.shift();
  }

  function observe(options = {}, stream) {
    const startedAt = now();
    const composition = analyzeRequestOptions(options);
    const record = {
      id: `rq-${++nextId}`,
      startedAt: new Date(startedAt).toISOString(),
      startedMs: startedAt,
      provider: typeof options.provider === 'string' ? options.provider : '',
      model: typeof options.model === 'string' ? options.model : '',
      purpose: typeof options.purpose === 'string' ? options.purpose : 'conversation',
      sessionId: typeof options.sessionId === 'string' ? options.sessionId : '',
      maxTokens: Number.isFinite(options.maxTokens) ? options.maxTokens : null,
      composition,
      outputChars: 0,
      usageSeen: false,
      inputTokens: 0,
      promptTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      estimated: false,
      status: 'running',
      finishReason: '',
      durationMs: 0,
      error: '',
    };
    pushEntry(record);
    active.set(record.id, record);
    return (async function* observed() {
      try {
        for await (const chunk of stream) {
          try {
            if (chunk?.type === 'usage' && chunk.usage && typeof chunk.usage === 'object') {
              const usage = chunk.usage;
              record.usageSeen = true;
              record.inputTokens = count(usage.inputTokens);
              record.cacheReadTokens = count(usage.cacheReadTokens);
              record.cacheWriteTokens = count(usage.cacheWriteTokens);
              record.outputTokens = count(usage.outputTokens);
              record.reasoningTokens = count(usage.reasoningTokens);
              record.promptTokens = record.inputTokens + record.cacheReadTokens + record.cacheWriteTokens;
              record.totalTokens = count(usage.totalTokens) || record.promptTokens + record.outputTokens;
              record.estimated = false;
            } else if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
              record.outputChars += chunk.text.length;
            } else if (chunk?.type === 'finish') {
              record.finishReason = chunk.reason?.kind || chunk.reason || 'stop';
              if (record.finishReason === 'error') {
                record.status = 'error';
                record.error = String(chunk.reason?.failure?.message || chunk.reason?.failure?.code || 'model error').slice(0, 200);
              }
            } else if (chunk?.type === 'error') {
              record.status = 'error';
              const err = chunk.error ?? chunk.message;
              record.error = String(err?.message || err || 'model error').slice(0, 200);
            }
          } catch { /* diagnostics must never interrupt the model stream */ }
          yield chunk;
        }
        if (record.status === 'running') record.status = record.status === 'error' ? 'error' : 'ok';
      } catch (error) {
        record.status = error?.name === 'AbortError' ? 'aborted' : 'error';
        record.error = String(error?.message || error).slice(0, 200);
        throw error;
      } finally {
        record.durationMs = Math.max(0, now() - startedAt);
        if (!record.usageSeen) {
          record.estimated = true;
          record.promptTokens = Math.ceil(composition.totalChars / 3.5);
          record.inputTokens = record.promptTokens;
          record.outputTokens = Math.ceil(record.outputChars / 3.5);
          record.totalTokens = record.promptTokens + record.outputTokens;
        }
        active.delete(record.id);
      }
    })();
  }

  function view({ limit = 20 } = {}) {
    const max = Math.min(100, Math.max(1, Number(limit) || 20));
    const recent = entries.slice(-max).reverse();
    const byPurpose = {};
    let requests = 0;
    let promptTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let totalTokens = 0;
    let estimatedCount = 0;
    const categoryChars = { fixed: 0, history: 0, ledger: 0, files: 0 };
    for (const item of entries) {
      requests += 1;
      promptTokens += item.promptTokens;
      outputTokens += item.outputTokens;
      cacheReadTokens += item.cacheReadTokens;
      totalTokens += item.totalTokens;
      if (item.estimated) estimatedCount += 1;
      byPurpose[item.purpose] = (byPurpose[item.purpose] || 0) + 1;
      for (const key of CATEGORIES) categoryChars[key] += item.composition.chars[key];
    }
    const totalChars = CATEGORIES.reduce((sum, key) => sum + categoryChars[key], 0);
    const shares = {};
    for (const key of CATEGORIES) shares[key] = totalChars > 0 ? +(categoryChars[key] / totalChars).toFixed(3) : 0;
    return {
      summary: {
        requests,
        promptTokens,
        outputTokens,
        cacheReadTokens,
        totalTokens,
        avgPromptTokens: requests ? Math.round(promptTokens / requests) : 0,
        avgOutputTokens: requests ? Math.round(outputTokens / requests) : 0,
        cacheReadShare: promptTokens > 0 ? +(cacheReadTokens / promptTokens).toFixed(3) : 0,
        estimatedCount,
        byPurpose,
        categoryChars,
        categoryShares: shares,
        retainedEntries: entries.length,
        maxEntries,
      },
      entries: recent,
    };
  }

  return { observe, view, clear() { entries.length = 0; active.clear(); } };
}

export function attachRequestDiagnostics(ctx, diagnostics, { enabled = () => true } = {}) {
  if (!ctx || typeof ctx.on !== 'function' || !diagnostics) return () => {};
  let off;
  try {
    off = ctx.on('llm/stream', (options, next) => {
      const stream = next();
      if (!enabled()) return stream;
      try { return diagnostics.observe(options, stream); }
      catch { return stream; }
    });
  } catch { return () => {}; }
  return () => { try { if (typeof off === 'function') off(); } catch { /* disposed */ } };
}
