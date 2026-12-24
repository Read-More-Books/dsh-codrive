import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { createStore } from '../lib/core.js';
import { createJournal } from '../lib/journal.js';
import { encodeProjectDir, humanTranscriptRows, planRecovery, readHumanTranscript, recoverHumanLedger } from '../lib/human-ledger.js';

const humanActor = { role: 'human', name: '用户' };
const row = (seq, at, message) => `${JSON.stringify({ type: 'user/message', seq, time: Date.parse(at), data: { message } })}\n`;
const human = (id, text) => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] });

test('host transcript parsing accepts only plain human messages, in order, and reads real compressed transcripts', () => {
  const base = mkdtempSync(join(tmpdir(), 'codrive-human-ledger-'));
  const dir = join(base, '项目 alpha');
  const sessionsRoot = join(base, 'host-sessions');
  const sessionId = 'session-81abc352-test';
  const folder = join(sessionsRoot, encodeProjectDir(dir), sessionId);
  mkdirSync(folder, { recursive: true });
  const text = [
    row(1, '2026-12-24T01:00:00.100Z', human('m-1', '第一条真实用户原话')),
    row(2, '2026-12-24T01:00:01.000Z', { id: 'm-2', role: 'user', source: { kind: 'agent', senderId: 'child-1' }, content: [{ type: 'text', text: '员工回报，不是用户原话' }] }),
    row(3, '2026-12-24T01:00:02.000Z', { id: 'm-3', role: 'tool', source: { kind: 'tool' }, content: [{ type: 'text', text: '工具输出' }] }),
    row(4, '2026-12-24T01:00:03.000Z', { id: 'm-4', role: 'user', source: { kind: 'runtime' }, content: [{ type: 'text', text: '系统提示，不是用户原话' }] }),
    row(5, '2026-12-24T01:00:04.200Z', { id: 'm-5', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '  第二条真实用户原话\n含换行  ' }] }),
    '{not valid json}\n',
    '{"type":"assistant/message","seq":6,"data":{"message":{"role":"assistant"}}}\n',
  ].join('');
  writeFileSync(join(folder, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(text)));
  const read = readHumanTranscript({ sessionsRoot, workspacePath: dir, sessionId });
  assert.equal(read.found, true);
  assert.equal(read.rows.length, 2, 'only role=user AND source.kind=user rows are human words');
  assert.deepEqual(read.rows.map((item) => item.messageId), ['m-1', 'm-5']);
  assert.equal(read.rows[1].text, '第二条真实用户原话\n含换行');
  assert.equal(read.rows[0].at, '2026-12-24T01:00:00.100Z');
  assert.equal(read.rows[1].seq, 5);
  assert.equal(read.malformed, 1);
  assert.equal(readHumanTranscript({ sessionsRoot, workspacePath: dir, sessionId: 'session-other' }).found, false);
  assert.equal(readHumanTranscript({ sessionsRoot, workspacePath: dir, sessionId: '../escape' }).found, false);
});

test('recovery links legacy wording without rewriting, appends every missed human message once, and mirrors the board', () => {
  const base = mkdtempSync(join(tmpdir(), 'codrive-human-recover-'));
  const dir = join(base, 'wallpaper');
  const root = join(base, 'state');
  const workspace = { key: 'workspace-alpha', path: dir };
  const actor = { role: 'system', name: '测试' };
  const store = createStore({ root });
  const journal = createJournal({ root });
  journal.bindPrimary(workspace, 'session-main', humanActor);
  const legacy = '帮我修一下这个共架台的输入问题';
  journal.addUtterance(workspace, legacy, humanActor);
  store.syncUtterances(workspace, journal.load(workspace).raw);

  const sessionsRoot = join(base, 'sessions');
  mkdirSync(sessionsRoot, { recursive: true });
  const transcriptFile = join(base, 'transcript.jsonl');
  const lines = [
    row(1, '2026-12-24T11:00:00.100Z', human('m-old', '帮我修一下这个共驾台的输入问题吧')),
    row(2, '2026-12-24T11:00:01.100Z', { id: 'agent-1', role: 'user', source: { kind: 'agent', senderId: 'child-1' }, content: [{ type: 'text', text: '员工：已完成' }] }),
    row(3, '2026-12-24T11:00:02.100Z', human('m-new', '全新的真实用户消息：先排查，再修复。')),
    row(4, '2026-12-24T11:00:03.100Z', { id: 'tool-1', role: 'tool', source: { kind: 'tool' }, content: [{ type: 'text', text: 'tool output' }] }),
    row(5, '2026-12-24T11:00:04.100Z', human('m-new', '同一宿主消息被重复扫描，不应重复入账')),
    row(6, '2026-12-24T11:00:05.100Z', human('m-long', `超长${'字'.repeat(5000)}`)),
  ];
  writeFileSync(transcriptFile, lines.join(''));
  const first = recoverHumanLedger({ workspace, store, journal, sessionsRoot, transcriptFile });
  assert.equal(first.found, true);
  assert.equal(first.hostHuman, 4, 'host parser returns all human rows in order; the planner deduplicates ids');
  assert.equal(first.linked, 1);
  assert.equal(first.appended, 1, 'duplicate host id and over-limit row are never appended');
  assert.equal(first.malformed, 0);
  let collab = journal.load(workspace);
  assert.deepEqual(collab.raw.map((u) => u.id), ['u-1', 'u-2']);
  assert.equal(collab.raw[0].text, legacy, 'legacy text is preserved verbatim, not replaced by the newer correction');
  assert.equal(collab.raw[0].messageId, 'm-old');
  assert.equal(collab.raw[0].origin, 'legacy-transcript-link');
  assert.equal(collab.raw[0].hostSeq, 1);
  assert.equal(collab.raw[1].text, '全新的真实用户消息：先排查，再修复。');
  assert.equal(collab.raw[1].at, '2026-12-24T11:00:02.100Z');
  assert.equal(collab.raw[1].messageId, 'm-new');
  assert.equal(collab.raw[1].origin, 'transcript-backfill');
  assert.equal(collab.raw[1].hostSeq, 3);
  assert.equal(collab.raw[1].by.role, 'human');
  let state = store.load(workspace);
  assert.deepEqual(state.utterances.map((u) => [u.id, u.text, u.status]), [['u-1', legacy, 'received'], ['u-2', '全新的真实用户消息：先排查，再修复。', 'received']]);
  const before = readFileSync(journal.fileOf(workspace), 'utf8');
  const second = recoverHumanLedger({ workspace, store, journal, sessionsRoot, transcriptFile });
  assert.equal(second.appended, 0);
  assert.equal(second.linked, 0);
  assert.equal(second.mirrored, 0);
  assert.equal(second.total, 2);
  assert.equal(readFileSync(journal.fileOf(workspace), 'utf8'), before, 'idempotent recovery writes no duplicate journal events');
  state = store.load(workspace);
  assert.equal(state.utterances.length, 2);
});

test('recovery never imports agent or tool rows, and a missing transcript is a clean no-op', () => {
  const hostRows = [
    { seq: 1, at: '2026-12-24T01:00:00.000Z', messageId: 'only-agent', text: 'Agent child sent a message' },
  ];
  const plan = planRecovery([], hostRows);
  assert.equal(plan.appends.length, 1, 'planner accepts already filtered human rows');
  assert.equal(humanTranscriptRows([JSON.stringify({ type: 'user/message', seq: 1, data: { message: { role: 'user', source: { kind: 'agent' }, content: 'x' } } })]).rows.length, 0);
  const base = mkdtempSync(join(tmpdir(), 'codrive-human-missing-'));
  const workspace = { key: 'workspace-empty', path: join(base, 'p') };
  const store = createStore({ root: join(base, 'state') });
  const journal = createJournal({ root: join(base, 'state') });
  assert.deepEqual(recoverHumanLedger({ workspace, store, journal, sessionsRoot: join(base, 'none'), transcriptFile: join(base, 'missing') }), { found: false, appended: 0, linked: 0 });
  journal.bindPrimary(workspace, 'session-test', humanActor);
  assert.deepEqual(recoverHumanLedger({ workspace, store, journal, sessionsRoot: join(base, 'none'), transcriptFile: join(base, 'missing') }), { found: false, appended: 0, linked: 0 });
  assert.equal(journal.load(workspace).raw.length, 0);
});
