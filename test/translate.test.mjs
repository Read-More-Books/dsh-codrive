import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPrefs } from '../lib/prefs.js';
import { translateText } from '../lib/translate.js';

test('machine translation is on demand, cached and preserves the original input', async () => {
  let calls = 0;
  let requested = '';
  const fetchImpl = async (url) => {
    calls += 1;
    requested = url;
    return { ok: true, status: 200, async json() { return [[['这是机器翻译。', 'This is a machine translation.']], null, 'en']; } };
  };
  const original = 'This is a machine translation.';
  const first = await translateText(original, { fetchImpl });
  assert.equal(first.text, '这是机器翻译。');
  assert.equal(first.machine, true);
  assert.equal(first.cached, false);
  assert.match(decodeURIComponent(requested), /[?&]sl=auto&tl=zh-CN/);
  const second = await translateText(original, { fetchImpl });
  assert.equal(second.cached, true);
  assert.equal(calls, 1, 'repeated click / rerender must not call the network again');
  assert.equal(original, 'This is a machine translation.', 'server input is immutable');
  assert.equal((await translateText('   ', { fetchImpl })).text, '');
  await assert.rejects(() => translateText('x'.repeat(6001), { fetchImpl }), /TEXT_TOO_LONG/);
});

test('recent-activity count is a bounded persisted choice, never arbitrary input', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codrive-prefs-'));
  try {
    const prefs = createPrefs({ root: dir });
    assert.equal(prefs.eventLimit, 10);
    assert.equal(prefs.setEventLimit(30).eventLimit, 30);
    assert.throws(() => prefs.setEventLimit(1000), /EVENT_LIMIT_NOT_ALLOWED/);
    assert.throws(() => prefs.setEventLimit('lots'), /EVENT_LIMIT_NOT_ALLOWED/);
    assert.equal(createPrefs({ root: dir }).eventLimit, 30, 'choice survives reload');
    assert.equal(prefs.enabled, true, 'changing display count does not toggle global enable');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('automatic update-check interval is a bounded persisted choice with a six-hour default', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codrive-update-prefs-'));
  try {
    const prefs = createPrefs({ root: dir });
    assert.equal(prefs.updateCheckMinutes, 360);
    assert.equal(prefs.setUpdateCheckMinutes(30).updateCheckMinutes, 30);
    assert.equal(prefs.eventLimit, 10, 'changing the update interval leaves other preferences alone');
    assert.throws(() => prefs.setUpdateCheckMinutes(7), /UPDATE_CHECK_INTERVAL_NOT_ALLOWED/);
    assert.throws(() => prefs.setUpdateCheckMinutes('daily'), /UPDATE_CHECK_INTERVAL_NOT_ALLOWED/);
    assert.throws(() => prefs.setUpdateCheckMinutes(null), /UPDATE_CHECK_INTERVAL_NOT_ALLOWED/);
    assert.equal(prefs.updateCheckMinutes, 30, 'a rejected value never changes the live setting');
    const reloaded = createPrefs({ root: dir });
    assert.equal(reloaded.updateCheckMinutes, 30, 'choice survives reload');
    reloaded.setEnabled(false);
    assert.equal(reloaded.updateCheckMinutes, 30, 'toggling enabled preserves the chosen interval');
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ updateCheckMinutes: 7 }), 'utf8');
    assert.equal(createPrefs({ root: dir }).updateCheckMinutes, 360, 'out-of-range persisted data falls back to the default');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
