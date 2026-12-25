// Bounded, deduplicated reads for the few host files this plugin inspects.
// The plugin cannot intercept the host Agent's own file tools; this module only
// budgets and caches plugin-controlled reads (host transcript recovery).
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';

const CACHE_MAX = 32;
const cache = new Map();
let cacheHits = 0;
let cacheMisses = 0;
let bytesRead = 0;

function remember(key, entry) {
  cache.set(key, entry);
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
}

function dropPartialFirstLine(text) {
  const at = text.indexOf('\n');
  return at >= 0 ? text.slice(at + 1) : text;
}

/**
 * Read a text file with an optional tail byte cap and mtime/size cache.
 * Returns { text, size, bytesRead, truncated, cached, partialLineDropped }.
 */
export function readTextFileBounded(file, { maxBytes = 0, tail = false, encoding = 'utf8' } = {}) {
  const stat = statSync(file);
  const cap = Number(maxBytes) || 0;
  const key = `${file}|${stat.mtimeMs}|${stat.size}|${cap}|${tail ? 'tail' : 'head'}|${encoding}`;
  const hit = cache.get(key);
  if (hit) {
    cacheHits += 1;
    return { ...hit, cached: true };
  }
  cacheMisses += 1;
  let raw;
  let truncated = false;
  let partialLineDropped = false;
  if (cap > 0 && stat.size > cap) {
    truncated = true;
    const fd = openSync(file, 'r');
    try {
      const buffer = Buffer.allocUnsafe(cap);
      const position = tail ? stat.size - cap : 0;
      let offset = 0;
      while (offset < cap) {
        const read = readSync(fd, buffer, offset, cap - offset, position + offset);
        if (read <= 0) break;
        offset += read;
      }
      raw = buffer.subarray(0, offset);
    } finally {
      closeSync(fd);
    }
  } else {
    raw = readFileSync(file);
  }
  bytesRead += raw.length;
  let text = raw.toString(encoding);
  if (truncated && tail) {
    const before = text;
    text = dropPartialFirstLine(text);
    partialLineDropped = before !== text;
  }
  const entry = { text, size: stat.size, bytesRead: raw.length, truncated, partialLineDropped };
  remember(key, entry);
  return { ...entry, cached: false };
}

export function readBufferFileBounded(file, { maxBytes = 0, tail = false } = {}) {
  const stat = statSync(file);
  const cap = Number(maxBytes) || 0;
  const key = `buf|${file}|${stat.mtimeMs}|${stat.size}|${cap}|${tail ? 'tail' : 'head'}`;
  const hit = cache.get(key);
  if (hit) {
    cacheHits += 1;
    return { ...hit, cached: true };
  }
  cacheMisses += 1;
  let raw;
  let truncated = false;
  if (cap > 0 && stat.size > cap) {
    truncated = true;
    const fd = openSync(file, 'r');
    try {
      const buffer = Buffer.allocUnsafe(cap);
      const position = tail ? stat.size - cap : 0;
      let offset = 0;
      while (offset < cap) {
        const read = readSync(fd, buffer, offset, cap - offset, position + offset);
        if (read <= 0) break;
        offset += read;
      }
      raw = Buffer.from(buffer.subarray(0, offset));
    } finally {
      closeSync(fd);
    }
  } else {
    raw = readFileSync(file);
  }
  bytesRead += raw.length;
  const entry = { buffer: raw, size: stat.size, bytesRead: raw.length, truncated };
  remember(key, entry);
  return { ...entry, cached: false };
}

export function fileBudgetStats() {
  const entries = [];
  for (const [key, value] of cache) entries.push({ key: key.split('|')[0], size: value.size, truncated: value.truncated });
  return { cacheEntries: cache.size, cacheHits, cacheMisses, totalBytesRead: bytesRead, recentFiles: entries.slice(-8) };
}

export function clearFileBudgetCache() {
  cache.clear();
  cacheHits = 0;
  cacheMisses = 0;
  bytesRead = 0;
}

/** Read a text file when present; returns null instead of throwing for missing files. */
export function readTextFileIfPresent(file, options = {}) {
  try {
    if (!existsSync(file)) return null;
    return readTextFileBounded(file, options);
  } catch {
    return null;
  }
}
