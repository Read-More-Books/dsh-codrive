import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_TOOL_OUTPUT_INLINE_CHARS, normalizeToolOutputInlineChars, projectToolOutputText,
  createToolOutputArchive, formatToolOutputNotice,
} from '../lib/tool-output.js';

test('tool output projection limit defaults to 8000 and rejects unsafe configuration', () => {
  assert.equal(DEFAULT_TOOL_OUTPUT_INLINE_CHARS, 8000);
  assert.equal(normalizeToolOutputInlineChars(), 8000);
  assert.equal(normalizeToolOutputInlineChars(null), 8000);
  assert.equal(normalizeToolOutputInlineChars(256), 256);
  assert.equal(normalizeToolOutputInlineChars(20_000), 20_000);
  for (const bad of [0, 255, 20_001, -1, 1.5, '3000', NaN, Infinity]) {
    assert.throws(() => normalizeToolOutputInlineChars(bad), RangeError);
  }
});

test('small text is untouched without a path; large text keeps a bounded head and tail plus a readable notice', () => {
  assert.equal(projectToolOutputText('x'.repeat(8000)), null);
  assert.equal(projectToolOutputText({ text: 'x'.repeat(5000) }), null);
  const raw = 'a'.repeat(1800) + 'm'.repeat(4700) + 'z'.repeat(1200);
  const shown = projectToolOutputText(raw, { path: 'C:/archive/run.txt', maxInlineChars: 3000 });
  assert.equal(shown.totalChars, 7700);
  assert.equal(shown.inlineChars, 3000);
  assert.equal(shown.omittedChars, 4700);
  assert.equal(shown.path, 'C:/archive/run.txt');
  assert.ok(shown.text.startsWith('a'.repeat(1800) + '\n\n[…中间部分未内联；原文见下方存档…]\n\n' + 'z'.repeat(1200)));
  assert.ok(shown.text.includes('工具已成功执行'));
  assert.ok(shown.text.includes('7700'));
  assert.ok(shown.text.includes('4700'));
  assert.ok(shown.text.includes('C:/archive/run.txt'));
  assert.ok(!shown.text.includes('m'.repeat(20)), 'the omitted middle must not enter the inline payload');
  assert.ok(shown.text.length < raw.length);
  assert.equal(shown.text, shown.text.trimEnd());
  assert.throws(() => projectToolOutputText(raw, { maxInlineChars: 3000 }), { name: 'TypeError' });
});

test('preview boundaries never split a UTF-16 surrogate pair', () => {
  // With a 256-char budget: head candidates are 154 code units, tail 102+1.
  const raw = 'a'.repeat(153) + '😀' + 'b'.repeat(100) + '😀' + 'c'.repeat(102);
  assert.equal(raw.length, 359);
  const shown = projectToolOutputText(raw, { path: 'C:/archive/emoji.txt', maxInlineChars: 256 });
  assert.equal(shown.inlineChars, 255);
  assert.equal(shown.omittedChars, 104);
  assert.equal(shown.inlineChars + shown.omittedChars, raw.length);
  assert.ok(shown.text.startsWith('a'.repeat(153) + '\n\n'));
  assert.ok(shown.text.includes('\n\n' + 'c'.repeat(102) + '\n\n'));
  const pieces = shown.text.split('\n\n');
  assert.equal(pieces.length, 4);
  const preview = pieces[0] + pieces[2];
  assert.equal(preview, 'a'.repeat(153) + 'c'.repeat(102));
  for (let i = 0; i < preview.length; i += 1) {
    const code = preview.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) assert.ok(i + 1 < preview.length && preview.charCodeAt(i + 1) >= 0xdc00 && preview.charCodeAt(i + 1) <= 0xdfff);
    if (code >= 0xdc00 && code <= 0xdfff) assert.ok(i > 0 && preview.charCodeAt(i - 1) >= 0xd800 && preview.charCodeAt(i - 1) <= 0xdbff);
  }
});

test('archive stores the exact UTF-8 text before returning a preview; repeated output gets independent readable files', () => {
  const base = mkdtempSync(join(tmpdir(), 'codrive-tool-output-'));
  try {
    const root = join(base, 'nested', 'tool-outputs');
    const archive = createToolOutputArchive({ root, maxInlineChars: 256 });
    assert.equal(archive.maxInlineChars, 256);
    assert.equal(archive.store('small'), null);
    assert.equal(existsSync(root), false, 'small output needs no archive directory or file');
    const raw = '开头😀' + '段'.repeat(700) + '尾巴\r\n';
    const first = archive.store(raw);
    const second = archive.store(raw);
    assert.ok(first.path.startsWith(root));
    assert.notEqual(first.path, second.path);
    assert.equal(first.totalChars, raw.length);
    assert.equal(first.inlineChars + first.omittedChars, raw.length);
    assert.ok(first.inlineChars <= 256);
    assert.equal(readFileSync(first.path, 'utf8'), raw);
    assert.equal(readFileSync(second.path, 'utf8'), raw);
    assert.ok(first.text.includes(first.path));
    assert.equal(formatToolOutputNotice({ path: first.path, totalChars: raw.length, omittedChars: first.omittedChars }).includes(first.path), true);
    const fileAsRoot = join(base, 'not-a-directory.txt');
    writeFileSync(fileAsRoot, 'occupied', 'utf8');
    const failed = createToolOutputArchive({ root: join(fileAsRoot, 'child'), maxInlineChars: 256 });
    assert.throws(() => failed.store(raw));
    assert.throws(() => createToolOutputArchive({ root: '', maxInlineChars: 256 }), TypeError);
    assert.throws(() => createToolOutputArchive({ root: base, maxInlineChars: 255 }), RangeError);
  } finally { rmSync(base, { recursive: true, force: true }); }
});
