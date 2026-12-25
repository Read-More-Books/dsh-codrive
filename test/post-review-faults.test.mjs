import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { apply } from '../index.js';
import { createContinuity, reviewFailure } from '../lib/continuity.js';
import { requestPlanReview } from '../lib/input-review.js';
import { workspaceFileName } from '../lib/core.js';
import { deriveAttention } from '../lib/attention.js';

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};

test('post-review failure outcomes distinguish interruption from unavailability without asking for confirmation', async () => {
  let genericAttempts = 0;
  const streamError = await requestPlanReview({
    callModel: async () => { genericAttempts += 1; throw new Error('upstream socket reset'); },
  }).catch((error) => error);
  assert.equal(genericAttempts, 2, 'existing bounded retry is kept; no unbounded retry is introduced');
  assert.equal(streamError.code, 'MODEL_FAILED');
  assert.equal(streamError.message, 'upstream socket reset', 'the underlying stream reason is preserved');
  const unavailable = reviewFailure(streamError);
  assert.equal(unavailable.status, 'unavailable');
  assert.equal(unavailable.error, 'upstream socket reset');
  assert.equal(unavailable.errorCode, 'MODEL_FAILED');
  assert.equal(unavailable.needsChoice, false);
  assert.match(unavailable.summary, /该条后台复审未完成/);

  let abortAttempts = 0;
  const aborted = await requestPlanReview({
    callModel: async () => {
      abortAttempts += 1;
      const error = new Error('cancelled by host');
      error.name = 'AbortError';
      throw error;
    },
  }).catch((error) => error);
  assert.equal(abortAttempts, 1);
  assert.equal(aborted.code, 'MODEL_ABORTED');
  const interrupted = reviewFailure(aborted);
  assert.equal(interrupted.status, 'interrupted');
  assert.equal(interrupted.errorCode, 'MODEL_ABORTED');
  assert.equal(interrupted.error, '模型审校取消');
  assert.equal(interrupted.needsChoice, false);

  const timedOut = await requestPlanReview({
    timeoutMs: 20,
    callModel: async (_context, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
  }).catch((error) => error);
  assert.equal(timedOut.code, 'MODEL_TIMEOUT');
  const timedOutReview = reviewFailure(timedOut);
  assert.equal(timedOutReview.status, 'interrupted');
  assert.equal(timedOutReview.errorCode, 'MODEL_TIMEOUT');
  assert.equal(timedOutReview.error, '模型审校超时');

  let modelCalls = 0;
  const noModel = await requestPlanReview({ llm: undefined }).catch((error) => error);
  assert.equal(noModel.code, 'MODEL_UNAVAILABLE');
  const noModelReview = reviewFailure(noModel);
  assert.equal(noModelReview.status, 'unavailable');
  assert.equal(noModelReview.errorCode, 'MODEL_UNAVAILABLE');
  assert.equal(noModelReview.error, '宿主未提供模型服务');
  const noSelection = await requestPlanReview({
    llm: { stream: async function* () { modelCalls += 1; yield { type: 'finish', reason: { kind: 'stop' } }; } },
    selection: null,
  }).catch((error) => error);
  assert.equal(modelCalls, 0);
  assert.equal(reviewFailure(noSelection).status, 'unavailable');
  assert.equal(reviewFailure(noSelection).error, '未选择当前对话模型');

  assert.equal(reviewFailure(new Error('')).status, 'unavailable');
  assert.equal(reviewFailure(null).errorCode, 'REVIEW_FAILED');
  assert.equal(reviewFailure({ name: 'AbortError' }).status, 'interrupted');
});

test('finishReview records a failure reason and timestamp once and never rewrites any terminal state', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codrive-review-terminal-'));
  try {
    const c = createContinuity({ root });
    const ws = { key: 'C:/demo', path: 'C:/demo' };
    const failed = c.beginReview(ws, 'msg-failed', '原话保持原样');
    const before = Date.parse(failed.item.receivedAt);
    const item = c.finishReview(ws, failed.item.id, reviewFailure(new Error('upstream socket reset')));
    assert.equal(item.status, 'unavailable');
    assert.equal(item.error, 'upstream socket reset');
    assert.equal(item.errorCode, 'REVIEW_FAILED');
    assert.match(item.summary, /该条后台复审未完成/);
    assert.equal(Number.isFinite(Date.parse(item.reviewedAt)) && Date.parse(item.reviewedAt) >= before, true);
    assert.equal(item.raw, '原话保持原样');
    assert.equal('alert' in item, false);
    assert.equal('ambiguity' in item, false);
    assert.equal('planDifference' in item, false);
    const firstRaw = readFileSync(join(root, 'post-reviews', workspaceFileName(ws.key)), 'utf8');
    await delay(8);
    const lateConflict = {
      status: 'needs_choice', needsChoice: true, summary: '迟到结果想覆盖',
      ambiguity: { planImpact: true, question: '要取消计划吗？', detail: 'x', planDifference: 'A 改成 B' },
    };
    const again = c.finishReview(ws, item.id, lateConflict);
    assert.equal(again.status, 'unavailable');
    assert.equal(again.error, 'upstream socket reset');
    assert.equal(again.reviewedAt, item.reviewedAt);
    assert.equal(again.summary, item.summary);
    assert.equal(c.finishReview(ws, item.id, { needsChoice: false, summary: '一致' }).status, 'unavailable');
    assert.equal(c.finishReview(ws, item.id, reviewFailure({ name: 'AbortError' })).status, 'unavailable');
    assert.equal(readFileSync(join(root, 'post-reviews', workspaceFileName(ws.key)), 'utf8'), firstRaw);

    const conflict = c.beginReview(ws, 'msg-conflict', '取消旧计划');
    const kept = c.finishReview(ws, conflict.item.id, lateConflict);
    assert.equal(kept.status, 'conflict');
    const conflictReviewedAt = kept.reviewedAt;
    await delay(8);
    assert.equal(c.finishReview(ws, conflict.item.id, reviewFailure(new Error('late failure'))).status, 'conflict');
    assert.equal(c.finishReview(ws, conflict.item.id, { needsChoice: false, summary: 'late pass' }).status, 'conflict');
    const conflictAfter = c.listReviews(ws).find((r) => r.id === kept.id);
    assert.equal(conflictAfter.reviewedAt, conflictReviewedAt);
    assert.equal('error' in conflictAfter, false);

    const passed = c.beginReview(ws, 'msg-passed', '补充一个测试');
    const passedFirst = c.finishReview(ws, passed.item.id, { needsChoice: false, summary: '一致' });
    assert.equal(passedFirst.status, 'passed');
    await delay(8);
    assert.equal(c.finishReview(ws, passed.item.id, reviewFailure(new Error('late failure'))).status, 'passed');
    assert.equal(c.finishReview(ws, passed.item.id, { needsChoice: false, summary: '另一份通过结果' }).summary, '一致');
    const passedAfter = c.listReviews(ws).find((r) => r.id === passed.item.id);
    assert.equal(passedAfter.reviewedAt, passedFirst.reviewedAt);
    assert.equal(passedAfter.summary, '一致');
    assert.equal('error' in passedAfter, false);

    const missing = c.beginReview(ws, 'msg-missing-result', '没有返回结果');
    const sealed = c.finishReview(ws, missing.item.id, null);
    assert.equal(sealed.status, 'unavailable');
    assert.equal(sealed.errorCode, 'REVIEW_FAILED');
    assert.match(sealed.summary, /该条后台复审未完成/);
    assert.equal(c.finishReview(ws, 'r-does-not-exist', reviewFailure(new Error('x'))), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('startup recovery seals only previous-generation reviewing rows and leaves current or legacy terminal rows alone', () => {
  const root = mkdtempSync(join(tmpdir(), 'codrive-review-recovery-'));
  try {
    const ws = { key: 'C:/demo', path: 'C:/demo' };
    const c1 = createContinuity({ root });
    const old = c1.beginReview(ws, 'msg-old', '旧宿主原话', { ownerSessionId: 'sess-old' });
    assert.equal(old.item.ownerSessionId, 'sess-old');
    const done = c1.beginReview(ws, 'msg-done', '已经审完');
    const passed = c1.finishReview(ws, done.item.id, { needsChoice: false, summary: '一致' });
    const oldGeneration = c1.hostGeneration;
    assert.equal(typeof oldGeneration, 'string');
    assert.equal(old.item.hostGeneration, oldGeneration);

    const c2 = createContinuity({ root });
    assert.notEqual(c2.hostGeneration, oldGeneration);
    assert.deepEqual(c2.recoveredAtStartup.map((r) => r.id), [old.item.id]);
    const recovered = c2.listReviews(ws).find((r) => r.id === old.item.id);
    assert.equal(recovered.status, 'interrupted');
    assert.equal(recovered.errorCode, 'HOST_GENERATION_CHANGED');
    assert.match(recovered.error, /宿主进程已重启/);
    assert.match(recovered.summary, /该条后台复审未完成/);
    assert.equal(Number.isFinite(Date.parse(recovered.reviewedAt)), true);
    assert.equal(recovered.raw, '旧宿主原话');
    assert.equal('alert' in recovered, false);
    assert.equal('acknowledgedAt' in recovered, false);
    const passedAfter = c2.listReviews(ws).find((r) => r.id === done.item.id);
    assert.deepEqual(passedAfter, passed, 'a terminal passed row is byte-for-byte untouched');

    const fresh = c2.beginReview(ws, 'msg-fresh', '新宿主原话', { ownerSessionId: 'sess-new' });
    assert.equal(fresh.item.status, 'reviewing');
    assert.equal(fresh.item.hostGeneration, c2.hostGeneration);
    assert.deepEqual(c2.recoverReviews(), [], 'same-generation recovery never seals the current review');
    assert.equal(c2.listReviews(ws).find((r) => r.id === fresh.item.id).status, 'reviewing');
    assert.equal(c2.finishReview(ws, fresh.item.id, { needsChoice: false, summary: '新代一致' }).status, 'passed');

    const again = c2.beginReview(ws, 'msg-next-restart', '再次重启留下');
    const c3 = createContinuity({ root });
    assert.deepEqual(c3.recoveredAtStartup.map((r) => r.id), [again.item.id]);
    const late = c3.finishReview(ws, again.item.id, { status: 'unavailable', error: '旧代迟到失败' });
    assert.equal(late.status, 'interrupted');
    assert.equal(late.errorCode, 'HOST_GENERATION_CHANGED');
    assert.equal(late.error, recovered.error);
    assert.equal(c3.recoverReviews().length, 0, 'recovery is idempotent');
    const finalRows = c3.listReviews(ws);
    assert.equal(finalRows.filter((r) => r.status === 'interrupted').length, 2);
    assert.equal(finalRows.find((r) => r.id === fresh.item.id).status, 'passed');

    const r = deriveAttention({ state: { postReviews: finalRows }, reviews: [], canAct: true });
    assert.equal(r.byKind.inputReviews, 0, 'unfinished reviews are a low-key notice, not a blocking chore');
    assert.equal(r.reviewIds.includes(again.item.id), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('old ledgers without a host generation are recovered once while legacy terminal and malformed files survive', () => {
  const root = mkdtempSync(join(tmpdir(), 'codrive-review-legacy-'));
  try {
    const dir = join(root, 'post-reviews');
    mkdirSync(dir, { recursive: true });
    const ws = { key: 'C:/legacy', path: 'C:/legacy' };
    const file = join(dir, workspaceFileName(ws.key));
    const legacyPassed = { id: 'r-passed-old', messageId: 'm-passed', raw: '旧原话', status: 'passed', receivedAt: '2026-12-22T00:00:00.000Z', reviewedAt: '2026-12-22T00:00:01.000Z', summary: '旧结论' };
    const legacyConflict = { id: 'r-conflict-old', messageId: 'm-conflict', raw: '另一条', status: 'conflict', receivedAt: '2026-12-22T00:00:00.000Z', reviewedAt: '2026-12-22T00:00:02.000Z', alert: '旧提醒', acknowledgedAt: '2026-12-22T00:00:03.000Z' };
    const legacyUnavailable = { id: 'r-unavailable-old', messageId: 'm-unavailable', raw: '第三条', status: 'unavailable', receivedAt: '2026-12-22T00:00:00.000Z', reviewedAt: '2026-12-22T00:00:04.000Z', error: '旧模型不可用' };
    const orphan = { id: 'r-orphan-legacy', messageId: 'm-orphan', raw: '崩溃前最后原话', status: 'reviewing', receivedAt: '2026-12-22T00:00:00.000Z' };
    writeFileSync(file, JSON.stringify({ items: [legacyPassed, legacyConflict, legacyUnavailable, orphan] }), 'utf8');
    writeFileSync(join(dir, 'broken.json'), '{not json', 'utf8');

    const c = createContinuity({ root });
    assert.deepEqual(c.recoveredAtStartup.map((r) => r.id), ['r-orphan-legacy']);
    const rows = c.listReviews(ws);
    assert.deepEqual(rows.filter((r) => r.id !== orphan.id), [legacyPassed, legacyConflict, legacyUnavailable]);
    const sealed = rows.find((r) => r.id === orphan.id);
    assert.equal(sealed.status, 'interrupted');
    assert.equal(sealed.errorCode, 'HOST_GENERATION_CHANGED');
    assert.equal(sealed.raw, '崩溃前最后原话');
    assert.equal(c.recoverReviews().length, 0);
    assert.equal(readFileSync(join(dir, 'broken.json'), 'utf8'), '{not json');
    assert.equal(existsSync(join(root, 'absent', 'post-reviews')), false);
    const empty = createContinuity({ root: join(root, 'absent') });
    assert.deepEqual(empty.recoveredAtStartup, []);
    assert.equal(existsSync(join(root, 'absent', 'post-reviews')), false, 'empty startup recovery never creates directories');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

async function post(route, method, body) {
  const req = Readable.from([Buffer.from(JSON.stringify(body ?? {}))]);
  req.method = 'POST';
  req.url = `/codrive/api/${method}`;
  let status = 0;
  let text = '';
  const res = {
    writeHead(code) { status = code; },
    end(chunk = '') { text += chunk; },
  };
  await route.handler(req, res);
  return { status, json: text ? JSON.parse(text) : null };
}

function createEnv({ planReviewMode = 'always', settings: extraSettings = {} } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'codrive-post-review-host-'));
  const dirA = join(tmp, 'alpha');
  mkdirSync(dirA, { recursive: true });
  const stateDir = join(tmp, 'state');
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, 'settings.json'), JSON.stringify({
    enabled: true,
    planReviewMode,
    contextBudget: { reviewDebounceMs: 0, reviewDedupWindowMs: 0, reviewFailureBackoffMs: 0 },
    ...extraSettings,
  }), 'utf8');
  const roots = [{ id: 'a', title: 'Alpha', path: dirA }];
  const sessions = new Map([['sess-a', { id: 'sess-a', session: { header: { cwd: dirA, title: '协调者', agentPreset: 'orch-coordinator' } } }]]);
  let behavior = async function* () { throw new Error('unexpected model call'); };
  const model = {
    calls: 0,
    lastInput: null,
    stream(input) { model.calls += 1; model.lastInput = input; return behavior(input); },
  };
  const services = {
    agents: { get: (id) => sessions.get(id) },
    workspaceRegistry: { list: () => roots },
    llm: model,
    agentDefaultModel: { currentSelection: () => ({ provider: 'fake', model: 'review' }) },
  };
  const attach = () => {
    const routes = [];
    const listeners = new Map();
    const warnings = [];
    const effects = [];
    const ctx = {
      logger: { warn: (...args) => warnings.push(args.join(' ')) },
      tools: { register() { return () => {}; } },
      systemPrompt: { context() { return () => {}; } },
      webServer: { register(route) { routes.push(route); return () => {}; } },
      effect(fn) { const dispose = fn(); effects.push(dispose); return dispose; },
      get(key) { return services[key]; },
      on(event, fn) {
        const list = listeners.get(event) || [];
        list.push(fn);
        listeners.set(event, list);
        return () => {};
      },
    };
    apply(ctx, { stateDir, updateAutoCheck: false });
    assert.equal(routes.length, 1);
    return { route: routes[0], listeners, warnings, effects };
  };
  return {
    tmp, dirA, stateDir, sessions, services, model, attach,
    setBehavior(fn) { behavior = fn; },
    reviewDir: join(stateDir, 'post-reviews'),
    cleanup() { rmSync(tmp, { recursive: true, force: true }); },
  };
}

function emitReview(host, env, id, text) {
  const message = Object.freeze({
    id, source: Object.freeze({ kind: 'user' }),
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
  });
  const listeners = host.listeners.get('agent/inbox/inserted') || [];
  assert.equal(listeners.length, 1);
  for (const listener of listeners) listener({ agent: env.sessions.get('sess-a'), message });
  return message;
}

async function view(host) {
  const res = await post(host.route, 'state', { sessionId: 'sess-a' });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return res.json.state;
}

async function untilReview(host, messageId, predicate, label) {
  const deadline = Date.now() + 3000;
  let last = null;
  while (Date.now() < deadline) {
    const state = await view(host);
    last = (state.postReviews || []).find((review) => review.messageId === messageId) || null;
    if (last && predicate(last)) return { review: last, state };
    await delay(10);
  }
  assert.fail(`timed out waiting for ${label}; last review: ${JSON.stringify(last)}`);
}

test('real inbox review failures end unavailable/interrupted, keep dispatch non-blocking, and never retry after a terminal state', async () => {
  const env = createEnv();
  try {
    const host = env.attach();
    const goal = await post(host.route, 'set_goal', { sessionId: 'sess-a', text: '当前计划保持不变' });
    assert.equal(goal.status, 200, JSON.stringify(goal.json));
    assert.equal(env.model.calls, 0);

    // 1) No model configured at all: review is unavailable, not passed, and no stream is attempted.
    const savedLlm = env.services.llm;
    env.services.llm = undefined;
    const rawNoModel = '这条原话不依赖后台模型，已经直发。';
    emitReview(host, env, 'msg-no-model', rawNoModel);
    const noModel = await untilReview(host, 'msg-no-model', (r) => r.status === 'unavailable', 'unavailable without llm');
    assert.equal(noModel.review.errorCode, 'MODEL_UNAVAILABLE');
    assert.equal(noModel.review.error, '宿主未提供模型服务');
    assert.equal(noModel.review.raw, rawNoModel);
    assert.equal(Number.isFinite(Date.parse(noModel.review.reviewedAt)), true);
    assert.equal(env.model.calls, 0);
    assert.equal(noModel.state.attention.reviewIds.includes(noModel.review.id), false);
    env.services.llm = savedLlm;

    // 2) A throwing stream: existing bounded retry twice, then a persisted reason; no rewriting or extra calls later.
    env.setBehavior(async function* () { throw new Error('upstream stream reset'); });
    const rawStream = '流抛错时也不改这句原话。';
    const beforeStreamCalls = env.model.calls;
    const streamMessage = emitReview(host, env, 'msg-stream-throw', rawStream);
    const streamed = await untilReview(host, 'msg-stream-throw', (r) => r.status === 'unavailable', 'unavailable after stream throw');
    assert.equal(env.model.calls - beforeStreamCalls, 2);
    assert.equal(streamed.review.errorCode, 'MODEL_FAILED');
    assert.equal(streamed.review.error, 'upstream stream reset');
    assert.equal(streamed.review.raw, rawStream);
    assert.equal(streamMessage.content[0].text, rawStream);
    assert.equal(Number.isFinite(Date.parse(streamed.review.reviewedAt)), true);
    assert.equal('alert' in streamed.review, false);
    await delay(40);
    assert.equal(env.model.calls - beforeStreamCalls, 2, 'terminal rows trigger no background retry');
    const beforeDuplicate = env.model.calls;
    emitReview(host, env, 'msg-stream-throw', '重复投递不会改原话');
    await delay(30);
    assert.equal(env.model.calls, beforeDuplicate);
    const duplicateAfter = (await view(host)).postReviews.find((r) => r.messageId === 'msg-stream-throw');
    assert.equal(duplicateAfter.status, 'unavailable');
    assert.equal(duplicateAfter.reviewedAt, streamed.review.reviewedAt);
    assert.equal(duplicateAfter.raw, rawStream);

    // 3) A stream that suspends mid-review proves direct dispatch does not wait for the review.
    //    It then aborts; the handler's finally path saves interrupted with its reason and time.
    const gate = deferred();
    const started = deferred();
    const settled = deferred();
    env.setBehavior(async function* () {
      started.resolve();
      try {
        yield { type: 'text-delta', text: '{"needsChoice":false,' };
        await gate.promise;
        const error = new Error('cancelled by host');
        error.name = 'AbortError';
        throw error;
      } finally { settled.resolve(); }
    });
    const rawAbort = '后台还在复审时，这句原话已经送达。';
    const callsBeforeAbort = env.model.calls;
    const message = emitReview(host, env, 'msg-aborted', rawAbort);
    await started.promise;
    const pending = await untilReview(host, 'msg-aborted', (r) => r.status === 'reviewing', 'reviewing while stream is pending');
    assert.equal(pending.review.raw, rawAbort);
    assert.equal(pending.review.errorCode, undefined);
    assert.equal(message.content[0].text, rawAbort, 'raw words are unchanged');
    assert.equal(pending.state.attention.reviewIds.includes(pending.review.id), false);
    gate.resolve();
    await settled.promise;
    const aborted = await untilReview(host, 'msg-aborted', (r) => r.status === 'interrupted', 'interrupted after stream abort');
    assert.equal(aborted.review.errorCode, 'MODEL_ABORTED');
    assert.equal(aborted.review.error, '模型审校取消');
    assert.match(aborted.review.summary, /该条后台复审未完成/);
    assert.equal(Number.isFinite(Date.parse(aborted.review.reviewedAt)), true);
    assert.equal(aborted.review.raw, rawAbort);
    assert.equal(env.model.calls - callsBeforeAbort, 1, 'aborted stream is not retried');
    assert.equal('alert' in aborted.review, false);
    assert.equal('ambiguity' in aborted.review, false);
    await delay(40);
    assert.equal(env.model.calls - callsBeforeAbort, 1);
    const abortedAgain = (await view(host)).postReviews.find((r) => r.messageId === 'msg-aborted');
    assert.equal(abortedAgain.status, 'interrupted');
    assert.equal(abortedAgain.reviewedAt, aborted.review.reviewedAt);
    assert.equal((await view(host)).attention.reviewIds.includes(aborted.review.id), false);
  } finally { env.cleanup(); }
});

test('plan review policy selects off/changes/always and forwards an optional cheap review route', async () => {
  const env = createEnv({ planReviewMode: 'changes' });
  try {
    const host = env.attach();
    const goal = await post(host.route, 'set_goal', { sessionId: 'sess-a', text: '保持当前计划' });
    assert.equal(goal.status, 200, JSON.stringify(goal.json));
    env.setBehavior(async function* () {
      yield { type: 'text-delta', text: '{"needsChoice":false,"summary":"一致"}' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    });
    emitReview(host, env, 'msg-ordinary', '请把登录页做得更好看');
    await delay(50);
    assert.equal(env.model.calls, 0, 'changes mode skips messages without plan-change signals');
    assert.equal((await view(host)).postReviews.length, 0);

    const route = await post(host.route, 'set_settings', { sessionId: 'sess-a', reviewRoute: { provider: 'cheap', model: 'mini', maxTokens: 321, effort: 'off' } });
    assert.equal(route.status, 200, JSON.stringify(route.json));
    emitReview(host, env, 'msg-change', '取消旧计划');
    const reviewed = await untilReview(host, 'msg-change', (r) => r.status === 'passed', 'plan-change message reviewed');
    assert.equal(env.model.calls, 1);
    assert.equal(reviewed.review.raw, '取消旧计划');
    assert.equal(env.model.lastInput.provider, 'cheap');
    assert.equal(env.model.lastInput.model, 'mini');
    assert.equal(env.model.lastInput.maxTokens, 321);
    assert.equal(env.model.lastInput.reasoningEffort, 'off');

    assert.equal((await post(host.route, 'set_settings', { sessionId: 'sess-a', planReviewMode: 'off' })).status, 200);
    emitReview(host, env, 'msg-off', '取消这个计划');
    await delay(50);
    assert.equal(env.model.calls, 1, 'off mode never calls the review model');
    assert.equal((await view(host)).postReviews.length, 1);

    assert.equal((await post(host.route, 'set_settings', { sessionId: 'sess-a', planReviewMode: 'always' })).status, 200);
    emitReview(host, env, 'msg-always', '顺手补个说明');
    const always = await untilReview(host, 'msg-always', (r) => r.status === 'passed', 'always mode reviews ordinary message');
    assert.equal(env.model.calls, 2);
    assert.equal(always.review.raw, '顺手补个说明');
  } finally { env.cleanup(); }
});

test('review debounce coalesces bursts, duplicate text is deduped, and failures enter backoff', async () => {
  const env = createEnv({
    planReviewMode: 'always',
    settings: { contextBudget: { reviewDebounceMs: 60, reviewDedupWindowMs: 60000, reviewFailureBackoffMs: 60000 } },
  });
  try {
    const host = env.attach();
    assert.equal((await post(host.route, 'set_goal', { sessionId: 'sess-a', text: '保持计划' })).status, 200);
    env.setBehavior(async function* () {
      yield { type: 'text-delta', text: '{"needsChoice":false,"summary":"一致"}' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    });
    emitReview(host, env, 'burst-1', '取消旧计划');
    await delay(15);
    emitReview(host, env, 'burst-2', '取消旧计划');
    const reviewed = await untilReview(host, 'burst-2', (r) => r.status === 'passed', 'coalesced burst reviewed');
    assert.equal(reviewed.review.raw, '取消旧计划');
    await delay(80);
    assert.equal(env.model.calls, 1, 'a quick burst produces one model call');
    assert.equal((await view(host)).postReviews.length, 1, 'earlier pending burst item is coalesced into the latest');
    emitReview(host, env, 'dup-3', '取消旧计划');
    await delay(120);
    assert.equal(env.model.calls, 1, 'same normalized text inside the dedup window is not re-reviewed');
    assert.equal((await view(host)).postReviews.length, 1);
  } finally { env.cleanup(); }

  const failEnv = createEnv({
    planReviewMode: 'always',
    settings: { contextBudget: { reviewDebounceMs: 0, reviewDedupWindowMs: 0, reviewFailureBackoffMs: 60000 } },
  });
  try {
    const host = failEnv.attach();
    assert.equal((await post(host.route, 'set_goal', { sessionId: 'sess-a', text: '保持计划' })).status, 200);
    failEnv.setBehavior(async function* () { throw new Error('provider down'); });
    emitReview(host, failEnv, 'fail-1', '取消旧计划');
    await untilReview(host, 'fail-1', (r) => r.status === 'unavailable', 'failed review saved');
    const callsAfterFailure = failEnv.model.calls;
    assert.equal(callsAfterFailure, 2, 'bounded in-review retry stays unchanged');
    emitReview(host, failEnv, 'fail-2', '改为另一个方向');
    await delay(80);
    assert.equal(failEnv.model.calls, callsAfterFailure, 'failure backoff suppresses follow-up review calls');
    assert.equal((await view(host)).postReviews.length, 1);
  } finally { failEnv.cleanup(); }
});

test('content-free acknowledgements skip the background review model call and leave no review row', async () => {
  const env = createEnv();
  try {
    const host = env.attach();
    const goal = await post(host.route, 'set_goal', { sessionId: 'sess-a', text: '保持当前计划' });
    assert.equal(goal.status, 200, JSON.stringify(goal.json));
    env.setBehavior(async function* () {
      yield { type: 'text-delta', text: '{"needsChoice":false,"summary":"一致"}' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    });
    for (const id of ['msg-ack-1', 'msg-ack-2']) {
      emitReview(host, env, id, id === 'msg-ack-1' ? '好的' : '收到啦！');
    }
    await delay(60);
    assert.equal(env.model.calls, 0, 'trivial acknowledgements never call the review model');
    assert.equal((await view(host)).postReviews.length, 0, 'no reviewing row is left behind');
    emitReview(host, env, 'msg-real', '取消当前计划');
    const reviewed = await untilReview(host, 'msg-real', (r) => r.status === 'passed', 'substantive review still runs');
    assert.equal(env.model.calls, 1);
    assert.equal(reviewed.review.raw, '取消当前计划');
  } finally { env.cleanup(); }
});

test('a new host generation seals the orphan as interrupted without replay billing, ignores the old late result, and keeps its own reviewing row alive', async () => {
  const env = createEnv();
  try {
    const oldHost = env.attach();
    const goal = await post(oldHost.route, 'set_goal', { sessionId: 'sess-a', text: '跨重启保持不变的计划' });
    assert.equal(goal.status, 200, JSON.stringify(goal.json));
    const gate = deferred();
    const started = deferred();
    const settled = deferred();
    env.setBehavior(async function* () {
      started.resolve();
      try {
        yield { type: 'text-delta', text: '{"needsChoice":false,"summary":"旧代迟到的一致结论"}' };
        await gate.promise;
        yield { type: 'finish', reason: { kind: 'stop' } };
      } finally { settled.resolve(); }
    });
    const rawOld = '宿主崩溃前已经直发的原话。';
    const oldMessage = emitReview(oldHost, env, 'msg-old-host', rawOld);
    await started.promise;
    const pending = await untilReview(oldHost, 'msg-old-host', (r) => r.status === 'reviewing', 'old generation reviewing');
    const files = readdirSync(env.reviewDir).filter((name) => name.endsWith('.json'));
    assert.equal(files.length, 1);
    const ledgerFile = join(env.reviewDir, files[0]);
    const diskPending = JSON.parse(readFileSync(ledgerFile, 'utf8')).items.find((r) => r.id === pending.review.id);
    assert.equal(typeof diskPending.hostGeneration, 'string');
    assert.equal(diskPending.ownerSessionId, 'sess-a');
    const oldGeneration = diskPending.hostGeneration;
    const receivedAt = diskPending.receivedAt;
    const callsAtCrash = env.model.calls;
    assert.equal(callsAtCrash, 1);

    // Simulated restart: a fresh plugin generation reads the same durable root.
    // It must not issue any model request while recovering.
    const newHost = env.attach();
    const recovered = await untilReview(newHost, 'msg-old-host', (r) => r.status === 'interrupted', 'old orphan interrupted at startup');
    assert.equal(recovered.review.errorCode, 'HOST_GENERATION_CHANGED');
    assert.match(recovered.review.error, /宿主进程已重启/);
    assert.match(recovered.review.summary, /该条后台复审未完成/);
    assert.equal(Number.isFinite(Date.parse(recovered.review.reviewedAt)), true);
    assert.equal(recovered.review.receivedAt, receivedAt);
    assert.equal(recovered.review.raw, rawOld);
    assert.equal(recovered.review.hostGeneration, oldGeneration);
    assert.equal(oldMessage.content[0].text, rawOld);
    assert.equal(env.model.calls, callsAtCrash, 'restart recovery performs zero model calls and cannot add billing');
    assert.equal(env.model.calls, 1, 'the original review was invoked exactly once');
    await delay(30);
    assert.equal(env.model.calls, callsAtCrash);

    // The old in-flight promise now finishes successfully. It must not overwrite interrupted.
    const recoveredReviewedAt = recovered.review.reviewedAt;
    gate.resolve();
    await settled.promise;
    await delay(60);
    const afterLate = await view(newHost);
    const stillInterrupted = afterLate.postReviews.find((r) => r.id === recovered.review.id);
    assert.equal(stillInterrupted.status, 'interrupted');
    assert.equal(stillInterrupted.reviewedAt, recoveredReviewedAt);
    assert.equal(stillInterrupted.errorCode, 'HOST_GENERATION_CHANGED');
    assert.equal(stillInterrupted.summary, recovered.review.summary);
    assert.equal(env.model.calls, callsAtCrash, 'the late old resolution causes no replay');
    assert.equal(afterLate.attention.reviewIds.includes(stillInterrupted.id), false);

    // A review created by the new live generation stays reviewing until its own outcome.
    const gate2 = deferred();
    const started2 = deferred();
    const settled2 = deferred();
    env.setBehavior(async function* () {
      started2.resolve();
      try {
        yield { type: 'text-delta', text: '{"needsChoice":false,"summary":"新代一致"}' };
        await gate2.promise;
        yield { type: 'finish', reason: { kind: 'stop' } };
      } finally { settled2.resolve(); }
    });
    const rawNew = '新宿主里刚发出的原话。';
    emitReview(newHost, env, 'msg-new-host', rawNew);
    await started2.promise;
    const fresh = await untilReview(newHost, 'msg-new-host', (r) => r.status === 'reviewing', 'new generation reviewing');
    assert.equal(fresh.review.hostGeneration !== oldGeneration, true);
    assert.equal(env.model.calls, callsAtCrash + 1);
    const diskDuringNew = JSON.parse(readFileSync(ledgerFile, 'utf8')).items;
    assert.equal(diskDuringNew.find((r) => r.id === recovered.review.id).status, 'interrupted');
    assert.equal(diskDuringNew.find((r) => r.id === fresh.review.id).status, 'reviewing');
    gate2.resolve();
    await settled2.promise;
    const passed = await untilReview(newHost, 'msg-new-host', (r) => r.status === 'passed', 'new review passed normally');
    assert.equal(passed.review.summary, '新代一致');
    assert.equal(passed.review.raw, rawNew);
    const finalRows = (await view(newHost)).postReviews;
    assert.equal(finalRows.find((r) => r.id === recovered.review.id).status, 'interrupted');
    assert.equal(env.model.calls, callsAtCrash + 1);
  } finally { env.cleanup(); }
});
