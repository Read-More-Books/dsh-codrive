// Host-native capture / recovery of the user's original words.
//
// The installed DSH writes every accepted human message to its session
// transcript. `agent/inbox/inserted` captures new messages in real time; this
// module is the read-only second source used to recover messages the old
// observer missed. Only role=user + source.kind=user rows are human words:
// tool results, agent reports, runtime instructions and PTC messages never
// enter the ledger. Recovery adds/links provenance; it never edits text.
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { LIMITS, normalizeText } from './core.js';
import { readBufferFileBounded, readTextFileBounded } from './file-budget.js';

const MAX_TEXT = LIMITS.utterance;

export function rawUserText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content.map((block) => block && block.type === 'text' && typeof block.text === 'string' ? block.text : '').join('\n').trim();
}

export function encodeProjectDir(workspacePath) {
  return `--${String(workspacePath).replace(/[\\/:]+/g, '-')}--`;
}

/** Parse host transcript rows. Exported pure for deterministic regression tests. */
export function humanTranscriptRows(rows) {
  const out = []; let malformed = 0;
  const list = Array.isArray(rows) ? rows : String(rows || '').split(/\r?\n/);
  for (let index = 0; index < list.length; index += 1) {
    const raw = list[index];
    if (!raw || (typeof raw === 'string' && !raw.trim())) continue;
    let row = raw;
    if (typeof raw === 'string') {
      try { row = JSON.parse(raw); } catch { malformed += 1; continue; }
    }
    if (!row || row.type !== 'user/message') continue;
    const message = row.data?.message ?? row.data;
    // The host uses role=user for several non-human injections too. Only the
    // explicit user source is an original human message.
    if (!message || message.role !== 'user' || message.source?.kind !== 'user') continue;
    const text = rawUserText(message);
    if (!text) continue;
    const seq = Number.isInteger(row.seq) ? row.seq : index + 1;
    const time = typeof row.time === 'number' && Number.isFinite(row.time) ? new Date(row.time).toISOString()
      : typeof row.time === 'string' && !Number.isNaN(Date.parse(row.time)) ? new Date(row.time).toISOString() : null;
    const messageId = typeof message.id === 'string' && /^[A-Za-z0-9._:-]{1,200}$/.test(message.id) ? message.id : `hostseq-${seq}`;
    out.push({ seq, at: time, messageId, text });
  }
  return { rows: out, malformed };
}

/** Locate and decode the bound primary's host-written transcript. Read-only. */
export function readHumanTranscript({ sessionsRoot, workspacePath, sessionId, transcriptFile = null, maxBytes = 524288 } = {}) {
  if (!sessionId || typeof sessionId !== 'string' || !/^[A-Za-z0-9._:-]{1,200}$/.test(sessionId) || sessionId.includes('..')) return { found: false, rows: [], malformed: 0 };
  const candidates = [];
  if (typeof transcriptFile === 'string' && transcriptFile) candidates.push(transcriptFile);
  const root = typeof sessionsRoot === 'string' && sessionsRoot ? sessionsRoot : join(process.env.DSH_HOME?.trim() || join(homedir(), '.dsh'), 'sessions');
  const dirs = [];
  if (typeof workspacePath === 'string' && workspacePath) dirs.push(encodeProjectDir(workspacePath));
  try { for (const name of readdirSync(root, { withFileTypes: true })) if (name.isDirectory() && !dirs.includes(name.name)) dirs.push(name.name); } catch { /* no host transcripts on this machine: realtime capture still works */ }
  for (const dir of dirs) {
    candidates.push(join(root, dir, sessionId, 'session.v4.jsonl.zstd'));
    candidates.push(join(root, dir, sessionId, 'session.v4.jsonl'));
  }
  let file = null;
  for (const candidate of candidates) { try { if (existsSync(candidate)) { file = candidate; break; } } catch { /* inaccessible candidate */ } }
  if (!file) return { found: false, rows: [], malformed: 0 };
  const cap = Number(maxBytes) > 0 ? Number(maxBytes) : 524288;
  let text;
  let bytesRead = 0;
  let truncated = false;
  let cached = false;
  if (file.endsWith('.zstd')) {
    // Compressed transcripts cannot be tail-seeked safely; cache the decompressed
    // tail so repeated recovery/polling never reads or inflates the file again.
    const read = readBufferFileBounded(file);
    bytesRead = read.bytesRead;
    cached = read.cached === true;
    const raw = zstdDecompressSync(read.buffer);
    text = raw.toString('utf8');
    if (text.length > cap) { text = text.slice(text.length - cap); truncated = true; text = text.slice(text.indexOf('\n') + 1); }
  } else {
    const read = readTextFileBounded(file, { maxBytes: cap, tail: true });
    text = read.text;
    bytesRead = read.bytesRead;
    truncated = read.truncated;
    cached = read.cached;
  }
  const parsed = humanTranscriptRows(text);
  return { found: true, file, ...parsed, bytesRead, truncated, cached };
}

function compact(value) {
  try { return String(value || '').normalize('NFKC').replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase(); } catch { return String(value || '').replace(/\s+/g, '').toLowerCase(); }
}
function bigrams(value) { const out = new Map(); for (let i = 0; i < value.length - 1; i += 1) { const k = value.slice(i, i + 2); out.set(k, (out.get(k) || 0) + 1); } return out; }
function similarity(a, b) {
  const x = compact(a); const y = compact(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.length < 4 || y.length < 4) return 0;
  const A = bigrams(x); const B = bigrams(y);
  let overlap = 0; let countA = 0; let countB = 0;
  for (const n of A.values()) countA += n;
  for (const n of B.values()) countB += n;
  for (const [k, n] of A) overlap += Math.min(n, B.get(k) || 0);
  return countA + countB ? (2 * overlap) / (countA + countB) : 0;
}

/**
 * Pure, order-preserving reconciliation plan. Existing raw rows are never
 * rewritten. Exact/near matches only link provenance to a legacy row; every
 * genuinely unrecorded host row is appended with its exact text and host time.
 */
export function planRecovery(rawRows, hostRows) {
  const raw = Array.isArray(rawRows) ? rawRows : [];
  const host = Array.isArray(hostRows) ? hostRows.filter((r) => r && typeof r.text === 'string').map((r) => ({ ...r, text: normalizeText(r.text) })).filter((r) => r.text && Array.from(r.text).length <= MAX_TEXT) : [];
  const known = new Set(raw.map((u) => u.messageId).filter(Boolean));
  const old = raw.filter((u) => !u.messageId);
  const available = host.filter((r) => !known.has(r.messageId));
  // Never link two host rows to the same provenance id.
  const uniqueHost = []; const seenHost = new Set();
  for (const row of available) { if (seenHost.has(row.messageId)) continue; seenHost.add(row.messageId); uniqueHost.push(row); }
  const n = old.length; const m = uniqueHost.length;
  const score = Array.from({ length: n }, (_, i) => Array.from({ length: m }, (_, j) => {
    const s = similarity(old[i].text, uniqueHost[j].text);
    return s === 1 || s >= 0.62 ? s : 0;
  }));
  const dp = Array.from({ length: n + 1 }, () => new Float64Array(m + 1));
  for (let i = 1; i <= n; i += 1) for (let j = 1; j <= m; j += 1) {
    dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1], score[i - 1][j - 1] ? dp[i - 1][j - 1] + score[i - 1][j - 1] : 0);
  }
  const links = []; const used = new Set();
  for (let i = n, j = m; i > 0 && j > 0;) {
    if (score[i - 1][j - 1] && Math.abs(dp[i][j] - (dp[i - 1][j - 1] + score[i - 1][j - 1])) < 1e-9) {
      links.unshift({ id: old[i - 1].id, messageId: uniqueHost[j - 1].messageId, origin: 'legacy-transcript-link', hostSeq: uniqueHost[j - 1].seq });
      used.add(uniqueHost[j - 1].messageId); i -= 1; j -= 1;
    } else if (dp[i - 1][j] >= dp[i][j - 1]) i -= 1; else j -= 1;
  }
  let next = raw.reduce((max, u) => Math.max(max, Number(/^u-(\d+)$/.exec(u.id)?.[1] || 0)), raw.length) + 1;
  const appends = [];
  for (const row of uniqueHost) {
    if (used.has(row.messageId)) continue;
    appends.push({ id: `u-${next}`, text: row.text, at: row.at, messageId: row.messageId, origin: 'transcript-backfill', hostSeq: row.seq });
    next += 1;
  }
  return { links, appends, skippedOversize: (Array.isArray(hostRows) ? hostRows.length : 0) - host.length };
}

/**
 * Reconcile one bound workspace's canonical ledger with its primary's host
 * transcript, then mirror raw rows to the board idempotently. A missing host
 * transcript is a normal empty result. Callers catch/log corrupt-ledger errors.
 */
export function recoverHumanLedger({ workspace, store, journal, sessionsRoot, transcriptFile, maxBytes } = {}) {
  if (!workspace || !journal || !store) return { found: false, appended: 0, linked: 0 };
  const prev = journal.load(workspace);
  if (prev.warning) return { found: false, appended: 0, linked: 0, warning: prev.warning };
  const sid = prev.primary?.sessionId;
  if (!sid) return { found: false, appended: 0, linked: 0 };
  const read = readHumanTranscript({ sessionsRoot, workspacePath: workspace.path || prev.workspace, sessionId: sid, transcriptFile, maxBytes });
  if (!read.found) return { found: false, appended: 0, linked: 0 };
  const plan = planRecovery(prev.raw, read.rows);
  let linked = 0; let appended = 0;
  for (const link of plan.links) {
    const result = journal.linkUtterance(workspace, link.id, { messageId: link.messageId, origin: link.origin, hostSeq: link.hostSeq }, { role: 'system', name: '共驾台' });
    if (result.changed) linked += 1;
  }
  for (const row of plan.appends) {
    const result = journal.addUtterance(workspace, row.text, { role: 'human', name: '用户', sessionId: sid }, { id: row.id, at: row.at, messageId: row.messageId, origin: row.origin, hostSeq: row.hostSeq });
    if (result.changed) appended += 1;
  }
  const collab = journal.load(workspace);
  const mirror = store.syncUtterances(workspace, collab.raw);
  return { found: true, file: read.file, appended, linked, mirrored: mirror.added, total: collab.raw.length, hostHuman: read.rows.length, malformed: read.malformed };
}
