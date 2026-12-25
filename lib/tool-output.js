// Recoverable projection for very large successful worker tool outputs.
// The command already ran and its full text is saved before the model sees the
// preview. This only shapes what is replayed into later model requests; it does
// not change tool arguments, canonical program values, errors, or permissions.
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// 8,000 keeps more original evidence inline and costs less per token on the
// two observed worker traces. toolOutputInlineChars can tune the trade-off.
export const DEFAULT_TOOL_OUTPUT_INLINE_CHARS = 8000;
const MIN_INLINE_CHARS = 256;
const MAX_INLINE_CHARS = 20_000;

export function normalizeToolOutputInlineChars(value) {
  if (value === undefined || value === null) return DEFAULT_TOOL_OUTPUT_INLINE_CHARS;
  if (!Number.isSafeInteger(value) || value < MIN_INLINE_CHARS || value > MAX_INLINE_CHARS) {
    throw new RangeError(`toolOutputInlineChars must be an integer from ${MIN_INLINE_CHARS} to ${MAX_INLINE_CHARS}`);
  }
  return value;
}

function isHighSurrogate(code) { return code >= 0xd800 && code <= 0xdbff; }
function isLowSurrogate(code) { return code >= 0xdc00 && code <= 0xdfff; }

function headSlice(text, count) {
  if (count <= 0) return '';
  let end = Math.min(count, text.length);
  if (end < text.length && isHighSurrogate(text.charCodeAt(end - 1))) end -= 1;
  return text.slice(0, end);
}

function tailSlice(text, count) {
  if (count <= 0) return '';
  let start = Math.max(0, text.length - count);
  if (start > 0 && isLowSurrogate(text.charCodeAt(start))) start += 1;
  return text.slice(start);
}

export function formatToolOutputNotice({ path, totalChars, omittedChars }) {
  return `【共驾台｜大输出已存档，工具已成功执行】全文 ${totalChars} 字符：${path}\n此处只内联首尾预览，中间 ${omittedChars} 字符未发送到上下文。需要时按需分段读取或检索该文件，只取必要片段；不要重跑同一命令，也不要把全文复述回来。`;
}

/** Return null when the text fits. No storage or rewrite is needed in that case. */
export function projectToolOutputText(text, { path, maxInlineChars = DEFAULT_TOOL_OUTPUT_INLINE_CHARS } = {}) {
  if (typeof text !== 'string') return null;
  const limit = normalizeToolOutputInlineChars(maxInlineChars);
  if (text.length <= limit) return null;
  if (typeof path !== 'string' || !path) throw new TypeError('an archived output needs a readable path');
  const head = headSlice(text, Math.ceil(limit * 0.6));
  const tail = tailSlice(text, Math.max(0, limit - head.length));
  const omittedChars = text.length - head.length - tail.length;
  const notice = formatToolOutputNotice({ path, totalChars: text.length, omittedChars });
  return {
    text: `${head}\n\n[…中间部分未内联；原文见下方存档…]\n\n${tail}\n\n${notice}`,
    path, totalChars: text.length, inlineChars: head.length + tail.length, omittedChars,
  };
}

export function createToolOutputArchive({ root, maxInlineChars = DEFAULT_TOOL_OUTPUT_INLINE_CHARS } = {}) {
  if (typeof root !== 'string' || !root.trim()) throw new TypeError('tool output archive needs a root directory');
  const limit = normalizeToolOutputInlineChars(maxInlineChars);
  return {
    root, maxInlineChars: limit,
    /** Save first, then return a bounded preview. Small text returns null. */
    store(text) {
      if (typeof text !== 'string' || text.length <= limit) return null;
      mkdirSync(root, { recursive: true });
      const path = join(root, `${randomUUID()}.txt`);
      writeFileSync(path, text, { encoding: 'utf8', flag: 'wx' });
      return projectToolOutputText(text, { path, maxInlineChars: limit });
    },
  };
}
