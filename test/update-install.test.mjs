import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  UpdateInstallError,
  createUpdateInstaller,
  defaultUpdateDownloadDir,
  inspectInstallRoot,
  parseUpdateTar,
} from '../lib/update-install.js';
import { archiveResponse, makeTar, makeUpdateArchive } from './update-fixture.mjs';

const ARCHIVE_URL = 'https://codeload.github.com/Read-More-Books/dsh-codrive/tar.gz/refs/tags/v9.9.9';
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const tempBase = (t) => {
  const base = mkdtempSync(join(tmpdir(), 'codrive-update-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return base;
};
const rejectsCode = (code) => (error) => error instanceof UpdateInstallError && error.code === code;

test('tar reader extracts only regular files below the archive root and rejects unsafe entries', () => {
  const tar = makeTar([
    { name: 'dsh-codrive-1.0.0/', directory: true },
    { name: 'dsh-codrive-1.0.0/index.js', data: 'export default 1;\n' },
    { name: 'dsh-codrive-1.0.0/lib/', directory: true },
    { name: 'dsh-codrive-1.0.0/lib/a.txt', data: 'hello\n' },
  ]);
  assert.deepEqual(parseUpdateTar(tar).map((file) => [file.path, file.data.toString('utf8')]), [
    ['index.js', 'export default 1;\n'],
    ['lib/a.txt', 'hello\n'],
  ]);
  assert.throws(() => parseUpdateTar(makeTar([{ name: '../outside.txt', data: 'no' }])), rejectsCode('UPDATE_ARCHIVE_UNSAFE'));
  assert.throws(() => parseUpdateTar(makeTar([{ name: '/root/index.js', data: 'no' }])), rejectsCode('UPDATE_ARCHIVE_UNSAFE'));
  assert.throws(() => parseUpdateTar(makeTar([
    { name: 'root/a.txt', data: 'one' },
    { name: 'root/a.txt', data: 'two' },
  ])), rejectsCode('UPDATE_ARCHIVE_INVALID'));
  const corrupt = Buffer.from(tar);
  corrupt[10] = 'x'.charCodeAt(0);
  assert.throws(() => parseUpdateTar(corrupt), rejectsCode('UPDATE_ARCHIVE_INVALID'));
  assert.throws(() => parseUpdateTar(Buffer.from('not a tar')), rejectsCode('UPDATE_ARCHIVE_INVALID'));
});

test('downloads are saved, verified, installed with backups, and leave unrelated files alone', async (t) => {
  const base = tempBase(t);
  const downloadsDir = join(base, 'downloads');
  const installRoot = join(base, 'plugin');
  mkdirSync(installRoot, { recursive: true });
  writeFileSync(join(installRoot, 'index.js'), 'old index\n');
  writeFileSync(join(installRoot, 'package.json'), '{"name":"dsh-codrive","version":"0.1.0"}');
  writeFileSync(join(installRoot, 'keep.txt'), 'local docs\n');
  const archive = makeUpdateArchive({
    version: '9.9.9',
    files: { 'index.js': 'new index\n', 'lib/new.txt': 'new file\n' },
  });
  const digest = sha256(archive);
  const calls = [];
  const installer = createUpdateInstaller({
    downloadsDir,
    installRoot,
    now: () => Date.UTC(2026, 11, 22, 12, 0, 0),
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return archiveResponse(archive, 200, { stream: true });
    },
  });
  const result = await installer.install({ version: '9.9.9', archiveUrl: ARCHIVE_URL, sha256: digest });
  assert.equal(result.ok, true);
  assert.equal(result.installed, true);
  assert.equal(result.restartRequired, true);
  assert.equal(result.version, '9.9.9');
  assert.equal(result.sha256, digest);
  assert.equal(result.bytes, archive.length);
  assert.equal(result.files, 3);
  assert.equal(result.filename, 'dsh-codrive-9.9.9.tar.gz');
  assert.equal(result.archivePath, join(downloadsDir, result.filename));
  assert.deepEqual(readFileSync(result.archivePath), archive);
  assert.equal(readFileSync(join(installRoot, 'index.js'), 'utf8'), 'new index\n');
  assert.equal(readFileSync(join(installRoot, 'lib', 'new.txt'), 'utf8'), 'new file\n');
  assert.equal(readFileSync(join(installRoot, 'keep.txt'), 'utf8'), 'local docs\n');
  assert.equal(readFileSync(join(result.backupDir, 'index.js'), 'utf8'), 'old index\n');
  assert.ok(result.backupDir.startsWith(join(downloadsDir, 'backups')));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, ARCHIVE_URL);
  assert.equal(calls[0].options.redirect, 'follow');
  assert.ok(calls[0].options.signal instanceof AbortSignal);
  assert.match(calls[0].options.headers['user-agent'], /^dsh-codrive\//);
});

test('allowInstall=false keeps the original plugin untouched while preserving the verified archive', async (t) => {
  const base = tempBase(t);
  const downloadsDir = join(base, 'downloads');
  const installRoot = join(base, 'plugin');
  mkdirSync(installRoot, { recursive: true });
  writeFileSync(join(installRoot, 'index.js'), 'still old\n');
  const archive = makeUpdateArchive({ version: '9.9.9', files: { 'index.js': 'new\n' } });
  const installer = createUpdateInstaller({ downloadsDir, installRoot, fetchImpl: async () => archiveResponse(archive) });
  const result = await installer.install({ version: '9.9.9', archiveUrl: ARCHIVE_URL }, { allowInstall: false });
  assert.equal(result.ok, true);
  assert.equal(result.installed, false);
  assert.equal(result.restartRequired, false);
  assert.equal(existsSync(result.archivePath), true);
  assert.equal(readFileSync(join(installRoot, 'index.js'), 'utf8'), 'still old\n');
});

test('checksum, manifest version and URL failures never save or install an archive', async (t) => {
  const base = tempBase(t);
  const downloadsDir = join(base, 'downloads');
  const installRoot = join(base, 'plugin');
  mkdirSync(installRoot, { recursive: true });
  writeFileSync(join(installRoot, 'index.js'), 'old\n');
  const archive = makeUpdateArchive({ version: '9.9.9', files: { 'index.js': 'new\n' } });
  let fetches = 0;
  const installer = createUpdateInstaller({
    downloadsDir,
    installRoot,
    fetchImpl: async () => { fetches += 1; return archiveResponse(archive); },
  });
  await assert.rejects(installer.install({ version: '9.9.9', archiveUrl: ARCHIVE_URL, sha256: '0'.repeat(64) }), rejectsCode('UPDATE_CHECKSUM_MISMATCH'));
  await assert.rejects(installer.install({ version: '9.9.8', archiveUrl: ARCHIVE_URL }), rejectsCode('UPDATE_VERSION_MISMATCH'));
  assert.equal(existsSync(downloadsDir), false, 'invalid archives are rejected before any file is written');
  await assert.rejects(installer.install({ version: '9.9.9', archiveUrl: 'http://example.invalid/a.tgz' }), rejectsCode('UPDATE_DOWNLOAD_URL_INVALID'));
  assert.equal(fetches, 2);
  assert.equal(readFileSync(join(installRoot, 'index.js'), 'utf8'), 'old\n');
});

test('a dirty or uncertain checkout only downloads the archive', async (t) => {
  const base = tempBase(t);
  const downloadsDir = join(base, 'downloads');
  const installRoot = join(base, 'plugin');
  mkdirSync(installRoot, { recursive: true });
  writeFileSync(join(installRoot, 'index.js'), 'old source\n');
  const archive = makeUpdateArchive({ version: '9.9.9', files: { 'index.js': 'new source\n' } });
  const installer = createUpdateInstaller({
    downloadsDir,
    installRoot,
    fetchImpl: async () => archiveResponse(archive),
    inspectRoot: () => ({ safe: false, reason: '检测到未提交改动' }),
  });
  const result = await installer.install({ version: '9.9.9', archiveUrl: ARCHIVE_URL });
  assert.equal(result.ok, true);
  assert.equal(result.installed, false);
  assert.equal(result.reason, '检测到未提交改动');
  assert.equal(existsSync(result.archivePath), true);
  assert.equal(readFileSync(join(installRoot, 'index.js'), 'utf8'), 'old source\n');

  const cleanRoot = join(base, 'no-git');
  mkdirSync(cleanRoot);
  assert.deepEqual(inspectInstallRoot(cleanRoot), { safe: true, reason: null });
  mkdirSync(join(cleanRoot, '.git'));
  assert.equal(inspectInstallRoot(cleanRoot, () => ({ status: 0, stdout: '' })).safe, true);
  assert.equal(inspectInstallRoot(cleanRoot, () => ({ status: 0, stdout: ' M index.js\n' })).safe, false);
  assert.match(inspectInstallRoot(cleanRoot, () => ({ status: 0, stdout: ' M index.js\n' })).reason, /未提交/);
  assert.equal(inspectInstallRoot(cleanRoot, () => ({ status: 128 })).safe, false);
  assert.equal(inspectInstallRoot(cleanRoot, () => { throw new Error('git missing'); }).safe, false);
});

test('streamed downloads stop at the byte limit without buffering the response', async (t) => {
  const base = tempBase(t);
  let cancelled = false;
  let arrayBufferCalled = false;
  const installer = createUpdateInstaller({
    downloadsDir: join(base, 'downloads'),
    installRoot: join(base, 'plugin'),
    maxBytes: 32,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      body: {
        getReader: () => ({
          read: async () => ({ done: false, value: new Uint8Array(4096) }),
          cancel: async () => { cancelled = true; },
          releaseLock: () => {},
        }),
      },
      arrayBuffer: async () => { arrayBufferCalled = true; return new ArrayBuffer(0); },
    }),
  });
  await assert.rejects(installer.install({ version: '9.9.9', archiveUrl: ARCHIVE_URL }), rejectsCode('UPDATE_ARCHIVE_TOO_LARGE'));
  assert.equal(cancelled, true);
  assert.equal(arrayBufferCalled, false);
  assert.equal(existsSync(join(base, 'downloads')), false);
});

test('a partial write failure restores previous files, removes new ones, and keeps the saved archive', async (t) => {
  const base = tempBase(t);
  const downloadsDir = join(base, 'downloads');
  const installRoot = join(base, 'plugin');
  mkdirSync(join(installRoot, 'blocked'), { recursive: true });
  const oldManifest = '{"name":"dsh-codrive","version":"0.1.0"}';
  writeFileSync(join(installRoot, 'package.json'), oldManifest);
  writeFileSync(join(installRoot, 'index.js'), 'old index\n');
  writeFileSync(join(installRoot, 'blocked', 'keep.txt'), 'keep me\n');
  const archive = makeUpdateArchive({
    version: '9.9.9',
    files: { 'index.js': 'new index\n', 'created.txt': 'new file\n', blocked: 'file collides with directory' },
  });
  const installer = createUpdateInstaller({ downloadsDir, installRoot, fetchImpl: async () => archiveResponse(archive) });
  await assert.rejects(installer.install({ version: '9.9.9', archiveUrl: ARCHIVE_URL }), (error) => {
    assert.equal(error.code, 'UPDATE_INSTALL_FAILED');
    assert.equal(existsSync(error.download.archivePath), true);
    assert.deepEqual(readFileSync(error.download.archivePath), archive);
    return true;
  });
  assert.equal(readFileSync(join(installRoot, 'package.json'), 'utf8'), oldManifest);
  assert.equal(readFileSync(join(installRoot, 'index.js'), 'utf8'), 'old index\n');
  assert.equal(readFileSync(join(installRoot, 'blocked', 'keep.txt'), 'utf8'), 'keep me\n');
  assert.equal(existsSync(join(installRoot, 'created.txt')), false);
  assert.deepEqual(readdirSync(installRoot).filter((name) => name.endsWith('.tmp')), []);
});

test('concurrent installs share one download and the default root is the plugin checkout', async (t) => {
  const base = tempBase(t);
  const downloadsDir = join(base, 'downloads');
  const installRoot = join(base, 'plugin');
  mkdirSync(installRoot, { recursive: true });
  const archive = makeUpdateArchive({ version: '9.9.9', files: { 'index.js': 'new\n' } });
  let release;
  const gate = new Promise((resolveGate) => { release = resolveGate; });
  let fetches = 0;
  const installer = createUpdateInstaller({
    downloadsDir,
    installRoot,
    fetchImpl: async () => { fetches += 1; await gate; return archiveResponse(archive); },
  });
  const first = installer.install({ version: '9.9.9', archiveUrl: ARCHIVE_URL });
  const second = installer.install({ version: '9.9.9', archiveUrl: ARCHIVE_URL });
  assert.equal(first, second);
  release();
  const results = await Promise.all([first, second]);
  assert.equal(fetches, 1);
  assert.equal(results[0].installed, true);
  assert.equal(results[1].installed, true);
  assert.equal(defaultUpdateDownloadDir({ DSH_HOME: join(base, 'home') }), join(base, 'home', 'downloads', 'dsh-codrive'));
  const defaults = createUpdateInstaller({ fetchImpl: async () => { throw new Error('never called'); } });
  assert.equal(resolve(defaults.installRoot), resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')));
  assert.equal(existsSync(join(defaults.installRoot, 'package.json')), true);
});
