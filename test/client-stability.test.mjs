import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// The real React + Edge smoke exercises the nodes and the live polling loop.
// These checks protect the two properties that are easy to lose when tuning
// that UI: no perpetual CSS pulse, and no new state object when nothing moved.
const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');

test('composer feedback never uses a perpetual CSS animation', () => {
  assert.doesNotMatch(source, /animation\s*:[^;{}]*\binfinite\b/,
    'a pulsing receipt/conflict/live dot flashes continuously while the user sends follow-ups');
  assert.doesNotMatch(source, /@keyframes\s+cdv-(?:live|receipt|conflict)-pulse\b/,
    'an orphaned infinite keyframe is a regression waiting to be reattached');
  assert.match(source, /\.cdv-entry-receipt-dot\{[^}]*flex:none;\}/,
    'the receipt dot stays visible as a static indicator');
  assert.match(source, /@keyframes cdv-receipt-arrive\{/,
    'the receipt keeps its single finite entrance transition');
});

test('equal host snapshots and unchanged receipts preserve the previous state object', () => {
  const sync = source.slice(source.indexOf('const onSync = (event) =>'), source.indexOf("window.addEventListener('codrive:state', onSync)"));
  assert.ok(sync.length > 100, 'the cross-surface sync listener exists');
  assert.match(sync, /prev\.view === detail\.state \|\| JSON\.stringify\(prev\.view\) === JSON\.stringify\(detail\.state\)/,
    'a broadcast carrying an equal fresh snapshot must not allocate a new view');
  assert.match(sync, /return unchanged \? prev : \{ \.\.\.prev, view: detail\.state, error: '' \}/,
    'the unchanged branch returns the identical state object');
  const receipt = source.slice(source.indexOf('const apply = (next) =>'), source.indexOf('const schedule = (delay) =>'));
  assert.ok(receipt.length > 100, 'the primary receipt projection exists');
  assert.match(receipt, /previous\.messageId === next\.messageId && previous\.delivery === next\.delivery && previous\.at === next\.at && previous\.expiresAt === next\.expiresAt/,
    'polling the same receipt must recognise every field that can change its rendering');
  assert.match(receipt, /return previous;/,
    'an unchanged 350ms poll returns the old receipt so React can bail out');
  assert.match(source, /JSON\.stringify\(prev\.view\) === JSON\.stringify\(data\.state\) && !prev\.error\) return prev;/,
    'a periodic full-state poll with no changes also keeps the old state');
});
