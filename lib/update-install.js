// Download and install a verified dsh-codrive source archive. This module has
// no dependency on Electron or the host process, so it can be exercised in an
// isolated directory without touching the running plugin.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync,
  rmSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { CURRENT_VERSION } from './update.js';

export const UPDATE_DOWNLOAD_DIR_NAME = 'dsh-codrive';
export const MAX_UPDATE_ARCHIVE_BYTES = 50 * 1024 * 1024;
export const MAX_UPDATE_UNPACKED_BYTES = 160 * 1024 * 1024;
export const MAX_UPDATE_FILES = 5000;

export class UpdateInstallError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'UpdateInstallError';
    this.code = code;
  }
}

/** Default place for downloaded packages. State can be overridden in tests. */
export function defaultUpdateDownloadDir(env = process.env) {
  const home = typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim()
    ? env.DSH_HOME.trim()
    : join(homedir(), '.dsh');
  return join(home, 'downloads', UPDATE_DOWNLOAD_DIR_NAME);
}

function safeVersion(version) {
  const value = String(version || '').trim();
  if (!/^[0-9A-Za-z][0-9A-Za-z._-]*$/.test(value)) {
    throw new UpdateInstallError('UPDATE_VERSION_INVALID', '更新包的版本号无效，未下载。');
  }
  return value;
}

function parseSha256(value) {
  if (value === null || value === undefined || value === '') return null;
  const digest = String(value).trim().replace(/^sha256:/i, '').toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(digest)) {
    throw new UpdateInstallError('UPDATE_DIGEST_INVALID', '更新源提供的 SHA-256 校验值格式无效，未下载。');
  }
  return digest;
}

async function readLimitedResponse(response, maxBytes) {
  const reader = response.body && typeof response.body.getReader === 'function'
    ? response.body.getReader() : null;
  if (!reader) {
    const raw = Buffer.from(await response.arrayBuffer());
    if (!raw.length) throw new UpdateInstallError('UPDATE_ARCHIVE_EMPTY', '下载到的更新包为空，请稍后重试。');
    if (raw.length > maxBytes) throw new UpdateInstallError('UPDATE_ARCHIVE_TOO_LARGE', '更新包超过安全大小限制，未保存。');
    return raw;
  }
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      total += chunk.length;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { /* the size limit is still enforced */ }
        throw new UpdateInstallError('UPDATE_ARCHIVE_TOO_LARGE', '更新包超过安全大小限制，未保存。');
      }
      chunks.push(chunk);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* stream already closed or cancelled */ }
  }
  if (!total) throw new UpdateInstallError('UPDATE_ARCHIVE_EMPTY', '下载到的更新包为空，请稍后重试。');
  return Buffer.concat(chunks, total);
}

async function downloadBytes({ url, fetchImpl, timeoutMs, maxBytes, headers }) {
  if (typeof fetchImpl !== 'function') {
    throw new UpdateInstallError('UPDATE_DOWNLOAD_UNSUPPORTED', '当前环境不支持下载更新。');
  }
  let parsed;
  try { parsed = new URL(url); } catch { parsed = null; }
  if (!parsed || parsed.protocol !== 'https:') {
    throw new UpdateInstallError('UPDATE_DOWNLOAD_URL_INVALID', '更新下载地址无效，未下载。');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    const response = await fetchImpl(parsed.href, { headers, signal: controller.signal, redirect: 'follow' });
    if (!response || !response.ok) {
      throw new UpdateInstallError('UPDATE_DOWNLOAD_HTTP', `下载更新失败（HTTP ${response ? response.status : '未知'}），请稍后重试。`);
    }
    const declared = Number(response.headers && typeof response.headers.get === 'function' ? response.headers.get('content-length') : NaN);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new UpdateInstallError('UPDATE_ARCHIVE_TOO_LARGE', '更新包超过安全大小限制，未下载。');
    }
    const canRead = (response.body && typeof response.body.getReader === 'function')
      || typeof response.arrayBuffer === 'function';
    if (!canRead) {
      throw new UpdateInstallError('UPDATE_DOWNLOAD_INVALID', '更新服务器返回的内容无法读取。');
    }
    return await readLimitedResponse(response, maxBytes);
  } catch (error) {
    if (error instanceof UpdateInstallError) throw error;
    if (controller.signal.aborted) throw new UpdateInstallError('UPDATE_DOWNLOAD_TIMEOUT', '下载更新超时，请检查网络后重试。');
    const message = error instanceof Error ? error.message : String(error);
    throw new UpdateInstallError('UPDATE_DOWNLOAD_FAILED', `下载更新失败：${message}`);
  } finally {
    clearTimeout(timer);
  }
}

function cString(buffer, start, length) {
  const part = buffer.subarray(start, start + length);
  const end = part.indexOf(0);
  return part.toString('utf8', 0, end < 0 ? part.length : end);
}

function parseOctal(buffer, start, length, field) {
  const raw = buffer.subarray(start, start + length).toString('ascii').replace(/\0.*$/s, '').trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) throw new UpdateInstallError('UPDATE_ARCHIVE_INVALID', `更新包损坏（${field} 无效），未安装。`);
  const value = Number.parseInt(raw, 8);
  if (!Number.isSafeInteger(value) || value < 0) throw new UpdateInstallError('UPDATE_ARCHIVE_INVALID', `更新包损坏（${field} 无效），未安装。`);
  return value;
}

function parsePax(buffer) {
  const result = {};
  let offset = 0;
  while (offset < buffer.length) {
    const space = buffer.indexOf(0x20, offset);
    if (space < 0) throw new UpdateInstallError('UPDATE_ARCHIVE_INVALID', '更新包的扩展头损坏，未安装。');
    const lengthText = buffer.toString('ascii', offset, space);
    if (!/^\d+$/.test(lengthText)) throw new UpdateInstallError('UPDATE_ARCHIVE_INVALID', '更新包的扩展头损坏，未安装。');
    const length = Number(lengthText);
    if (!Number.isSafeInteger(length) || length <= space - offset + 1 || offset + length > buffer.length) {
      throw new UpdateInstallError('UPDATE_ARCHIVE_INVALID', '更新包的扩展头长度无效，未安装。');
    }
    const end = offset + length;
    const record = buffer.subarray(space + 1, buffer[end - 1] === 0x0a ? end - 1 : end);
    const equal = record.indexOf(0x3d);
    if (equal > 0) {
      const key = record.toString('utf8', 0, equal);
      const value = record.toString('utf8', equal + 1);
      if (key === 'path') result.path = value;
      if (key === 'size') {
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new UpdateInstallError('UPDATE_ARCHIVE_INVALID', '更新包的文件大小无效，未安装。');
        result.size = Number(value);
      }
    }
    offset = end;
  }
  return result;
}

function archivePath(raw) {
  if (typeof raw !== 'string' || !raw || raw.includes('\0')) {
    throw new UpdateInstallError('UPDATE_ARCHIVE_INVALID', '更新包包含无效文件名，未安装。');
  }
  const normalized = raw.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new UpdateInstallError('UPDATE_ARCHIVE_UNSAFE', '更新包包含绝对路径，已拒绝安装。');
  }
  const parts = [];
  for (const part of normalized.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') throw new UpdateInstallError('UPDATE_ARCHIVE_UNSAFE', '更新包包含越界路径，已拒绝安装。');
    parts.push(part);
  }
  // GitHub source archives wrap everything in one top-level directory.
  parts.shift();
  return parts.length ? parts.join('/') : null;
}

/** Parse an uncompressed tar in memory. Only regular files and directories are accepted. */
export function parseUpdateTar(tar) {
  if (!Buffer.isBuffer(tar) || tar.length < 1024) throw new UpdateInstallError('UPDATE_ARCHIVE_INVALID', '更新包不是有效的 tar 归档，未安装。');
  const files = [];
  const seen = new Set();
  let offset = 0;
  let next = null;
  let total = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    offset += 512;
    if (header.every((byte) => byte === 0)) break;
    const expectedChecksum = parseOctal(header, 148, 8, '校验和');
    let actualChecksum = 0;
    for (let index = 0; index < 512; index += 1) actualChecksum += index >= 148 && index < 156 ? 32 : header[index];
    if (expectedChecksum !== actualChecksum) throw new UpdateInstallError('UPDATE_ARCHIVE_INVALID', '更新包校验失败，未安装。');
    const type = String.fromCharCode(header[156] || 0);
    let size = parseOctal(header, 124, 12, '文件大小');
    if (next && next.size !== undefined) size = next.size;
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > tar.length) {
      throw new UpdateInstallError('UPDATE_ARCHIVE_INVALID', '更新包条目长度超出范围，未安装。');
    }
    const data = tar.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;
    if (offset > tar.length) throw new UpdateInstallError('UPDATE_ARCHIVE_INVALID', '更新包被截断，未安装。');
    if (type === 'x' || type === 'g') {
      if (type === 'x') next = { ...(next || {}), ...parsePax(data) };
      continue;
    }
    if (type === 'L') {
      next = { ...(next || {}), path: data.toString('utf8').replace(/\0.*$/s, '') };
      continue;
    }
    const pax = next || {};
    next = null;
    let name = cString(header, 0, 100);
    const prefix = cString(header, 345, 155);
    if (prefix) name = `${prefix}/${name}`;
    if (pax.path !== undefined) name = pax.path;
    if (type === '5') {
      archivePath(name);
      continue;
    }
    if (!['0', '\0', '7'].includes(type)) continue;
    const relative = archivePath(name);
    if (!relative) continue;
    if (seen.has(relative)) throw new UpdateInstallError('UPDATE_ARCHIVE_INVALID', `更新包包含重复文件 ${relative}，未安装。`);
    seen.add(relative);
    total += size;
    if (total > MAX_UPDATE_UNPACKED_BYTES || files.length >= MAX_UPDATE_FILES) {
      throw new UpdateInstallError('UPDATE_ARCHIVE_TOO_LARGE', '更新包解压后的内容超过安全限制，未安装。');
    }
    files.push({ path: relative, data });
  }
  if (!files.length) throw new UpdateInstallError('UPDATE_ARCHIVE_INVALID', '更新包中没有可安装的文件。');
  return files;
}

function unpackArchive(buffer) {
  let tar;
  try {
    tar = gunzipSync(buffer, { maxOutputLength: MAX_UPDATE_UNPACKED_BYTES });
  } catch (error) {
    if (error && (error.code === 'ERR_BUFFER_TOO_LARGE' || /larger than|buffer/i.test(String(error.message)))) {
      throw new UpdateInstallError('UPDATE_ARCHIVE_TOO_LARGE', '更新包解压后的内容超过安全限制，未安装。');
    }
    throw new UpdateInstallError('UPDATE_ARCHIVE_INVALID', '更新包不是有效的 tar.gz 文件，未安装。');
  }
  return { tar, files: parseUpdateTar(tar) };
}

function manifestFrom(files) {
  const entry = files.find((file) => file.path === 'package.json');
  if (!entry) throw new UpdateInstallError('UPDATE_ARCHIVE_INVALID', '更新包里没有 package.json，已拒绝安装。');
  let manifest;
  try {
    manifest = JSON.parse(entry.data.toString('utf8'));
  } catch {
    throw new UpdateInstallError('UPDATE_ARCHIVE_INVALID', '更新包里的 package.json 无法解析，已拒绝安装。');
  }
  if (!manifest || manifest.name !== 'dsh-codrive' || typeof manifest.version !== 'string') {
    throw new UpdateInstallError('UPDATE_ARCHIVE_INVALID', '更新包不是共驾台插件，已拒绝安装。');
  }
  return manifest;
}

/**
 * Refuse to overwrite a developer checkout with uncommitted tracked changes.
 * Packaged copies have no .git and are safe to update; untracked work such as
 * research notes does not block an update.
 */
export function inspectInstallRoot(root, runGit = spawnSync) {
  if (!existsSync(join(root, '.git'))) return { safe: true, reason: null };
  let result;
  try {
    result = runGit('git', ['-C', root, 'status', '--porcelain', '--untracked-files=no'], { encoding: 'utf8', windowsHide: true });
  } catch (error) {
    return { safe: false, reason: '无法确认插件目录是否有本地改动，已保留下载包、未覆盖本地文件。' };
  }
  if (!result || result.error || result.status !== 0) {
    return { safe: false, reason: '无法确认插件目录是否有本地改动，已保留下载包、未覆盖本地文件。' };
  }
  if (String(result.stdout || '').trim()) {
    return { safe: false, reason: '检测到插件目录有未提交的本地改动，为保护你的工作只下载安装包、未覆盖本地文件。' };
  }
  return { safe: true, reason: null };
}

function tempSibling(target) {
  return `${target}.codrive-update-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`;
}

function replaceFile(target, bytes) {
  const temporary = tempSibling(target);
  writeFileSync(temporary, bytes, { mode: 0o600 });
  try {
    renameSync(temporary, target);
  } catch (error) {
    try { rmSync(temporary, { force: true }); } catch { /* best effort */ }
    throw error;
  }
}

export function createUpdateInstaller({
  fetchImpl = globalThis.fetch,
  downloadsDir = defaultUpdateDownloadDir(),
  installRoot = fileURLToPath(new URL('../', import.meta.url)),
  now = () => Date.now(),
  timeoutMs = 120000,
  maxBytes = MAX_UPDATE_ARCHIVE_BYTES,
  inspectRoot = inspectInstallRoot,
} = {}) {
  let inflight = null;

  async function install(meta, { allowInstall = true } = {}) {
    const version = safeVersion(meta && meta.version);
    const expected = parseSha256(meta && meta.sha256);
    const archiveUrl = meta && meta.archiveUrl;
    if (!archiveUrl) throw new UpdateInstallError('UPDATE_DOWNLOAD_URL_INVALID', '没有可用的更新包下载地址，请重新检查更新。');
    const downloadedAt = new Date(Number(now())).toISOString();
    const archive = await downloadBytes({
      url: archiveUrl,
      fetchImpl,
      timeoutMs,
      maxBytes,
      headers: { accept: 'application/gzip, application/octet-stream', 'user-agent': `dsh-codrive/${CURRENT_VERSION}` },
    });
    const sha256 = createHash('sha256').update(archive).digest('hex');
    if (expected && sha256 !== expected) {
      throw new UpdateInstallError('UPDATE_CHECKSUM_MISMATCH', '更新包 SHA-256 校验未通过，未保存、未安装。');
    }
    const { files } = unpackArchive(archive);
    const manifest = manifestFrom(files);
    if (manifest.version !== version) {
      throw new UpdateInstallError('UPDATE_VERSION_MISMATCH', `更新包版本 v${manifest.version} 与检查到的 v${version} 不一致，请重新检查后再试。`);
    }
    mkdirSync(downloadsDir, { recursive: true });
    const filename = `dsh-codrive-${version}.tar.gz`;
    const archivePath = join(downloadsDir, filename);
    const temporaryArchive = tempSibling(archivePath);
    writeFileSync(temporaryArchive, archive, { mode: 0o600 });
    try {
      renameSync(temporaryArchive, archivePath);
    } catch (error) {
      rmSync(temporaryArchive, { force: true });
      throw new UpdateInstallError('UPDATE_SAVE_FAILED', `下载完成但保存安装包失败：${error.message}`);
    }
    const downloaded = {
      ok: true,
      version,
      filename,
      archivePath,
      bytes: archive.length,
      sha256,
      downloadedAt,
    };
    if (!allowInstall || !installRoot) return { ...downloaded, installed: false, restartRequired: false, reason: null };
    const safety = inspectRoot(installRoot);
    if (!safety || !safety.safe) {
      return { ...downloaded, installed: false, restartRequired: false, reason: (safety && safety.reason) || '已保留下载包、未覆盖本地文件。' };
    }

    const targetRoot = resolve(installRoot);
    const stamp = downloadedAt.replace(/[:.]/g, '-');
    const backupDir = join(downloadsDir, 'backups', `${version}-${stamp}-${Math.random().toString(16).slice(2, 10)}`);
    const backups = [];
    const created = [];
    let backupDirReady = false;
    try {
      for (const file of files) {
        const target = resolve(targetRoot, file.path);
        if (target !== targetRoot && !target.startsWith(`${targetRoot}${sep}`)) {
          throw new UpdateInstallError('UPDATE_ARCHIVE_UNSAFE', '更新包含越界目标路径，已回滚。');
        }
        if (existsSync(target)) {
          if (!backupDirReady) { mkdirSync(backupDir, { recursive: true }); backupDirReady = true; }
          const backup = join(backupDir, file.path);
          mkdirSync(dirname(backup), { recursive: true });
          copyFileSync(target, backup);
          backups.push({ target, backup });
        } else {
          created.push(target);
        }
        mkdirSync(dirname(target), { recursive: true });
        replaceFile(target, file.data);
      }
    } catch (error) {
      for (const { target, backup } of backups.reverse()) {
        try { copyFileSync(backup, target); } catch { /* report the original failure */ }
      }
      for (const target of created.reverse()) {
        try { rmSync(target, { force: true }); } catch { /* best effort */ }
      }
      if (error instanceof UpdateInstallError) {
        error.download = downloaded;
        throw error;
      }
      const failure = new UpdateInstallError('UPDATE_INSTALL_FAILED', `更新包已下载，但写入插件目录失败，已尽量恢复原文件：${error.message}`);
      failure.download = downloaded;
      throw failure;
    }
    return {
      ...downloaded,
      installed: true,
      restartRequired: true,
      installRoot: targetRoot,
      backupDir: backupDirReady ? backupDir : null,
      files: files.length,
    };
  }

  return {
    install(meta, options) {
      if (inflight) return inflight;
      inflight = install(meta, options).finally(() => { inflight = null; });
      return inflight;
    },
    downloadsDir,
    installRoot,
  };
}
