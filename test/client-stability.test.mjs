import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

// The real React + Edge smoke exercises the rendered nodes and polling loop.
// These checks protect properties that are easy to lose when tuning the UI:
// no perpetual CSS pulse, no resurrected raise-message receipt, and no new
// state object when a broadcast/poll carried nothing new.
const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');

test('v0.34 UI has no perpetual CSS animation and no priority-receipt presentation', () => {
  assert.doesNotMatch(source, /animation\s*:[^;{}]*\binfinite\b/, 'no element flashes forever while the user sends follow-ups');
  assert.doesNotMatch(source, /@keyframes\s+cdv-/, 'obsolete receipt/live/conflict keyframes are deleted with their nodes');
  assert.doesNotMatch(source, /cdv-entry-receipt|usePrimaryReceipt|primary_receipt|primaryReceipt/, 'the priority receipt projection, RPC polling and DOM are gone');
  assert.doesNotMatch(source, /已插话|已优先排队|已捕获|当前模型步结束后优先处理|当前步结束后优先处理/, 'old raise/interject copy is not left behind in the client');
  assert.equal(existsSync(new URL('../lib/primary-inbox.js', import.meta.url)), false, 'the remove/steer/followup reordering module is deleted');
});

test('equal host snapshots preserve the previous state object', () => {
  const poll = source.slice(source.indexOf('const refresh = useCallback('), source.indexOf('useEffect(() => {', source.indexOf('const refresh = useCallback(')));
  assert.ok(poll.length > 100, 'the periodic refresh exists');
  assert.match(poll, /JSON\.stringify\(prev\.view\) === JSON\.stringify\(data\.state\) && !prev\.error\) return prev;/, 'a periodic poll with no changes keeps the old state so React can bail out');
  assert.match(poll, /if \(prev\.view && JSON\.stringify\(prev\.view\) === JSON\.stringify\(data\.state\) && !prev\.error\) return prev;/, 'the unchanged poll branch returns the identical object');
  const sync = source.slice(source.indexOf('const onSync = (event) =>'), source.indexOf("window.addEventListener('codrive:state', onSync)"));
  assert.ok(sync.length > 100, 'the cross-surface sync listener exists');
  assert.match(sync, /prev\.view === detail\.state \|\| JSON\.stringify\(prev\.view\) === JSON\.stringify\(detail\.state\)/, 'an equal direct or cloned broadcast must not allocate a new view');
  assert.match(sync, /return unchanged \? prev : \{ \.\.\.prev, view: detail\.state, error: '' \}/, 'the unchanged branch returns the identical state object');
});
