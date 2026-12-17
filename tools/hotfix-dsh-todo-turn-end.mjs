// DSH host hotfix: clear the native `todos` projection on turn/end as well as turn/start.
// Re-run this after upgrading DSH Desktop. Usage (pass the archive path explicitly,
// or set DSH_ASAR / DSH_NODE_EXECUTABLE):
//   node tools/hotfix-dsh-todo-turn-end.mjs --check --asar=<absolute path to app.asar>
//   node tools/hotfix-dsh-todo-turn-end.mjs --apply --asar=<absolute path to app.asar>
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

const args = process.argv.slice(2)
const apply = args.includes('--apply')
const check = args.includes('--check')
if (apply === check) {
  console.error('Use exactly one of --check or --apply')
  process.exit(2)
}
const argAsar = args.find(a => a.startsWith('--asar='))?.slice('--asar='.length)
const installExe = process.env.DSH_NODE_EXECUTABLE
const asar = argAsar ?? process.env.DSH_ASAR ?? (installExe ? path.join(path.dirname(installExe), 'resources', 'app.asar') : undefined)
if (!asar) {
  console.error('Provide --asar=<absolute path to app.asar> or set DSH_ASAR (or DSH_NODE_EXECUTABLE).')
  process.exit(2)
}

const OLD_EXPR = 'if (event.type === "turn/start") return null;'
const NEW_EXPR = 'if (/^turn\\//.test(event.type)) return null;'
if (NEW_EXPR.length > OLD_EXPR.length) throw new Error('hotfix must not grow the file')

const buf = fs.readFileSync(asar)
const headerSize = buf.readUInt32LE(4)
const strLen = buf.readUInt32LE(12)
const base = 8 + headerSize
const headerStart = 16
const header = JSON.parse(buf.subarray(headerStart, headerStart + strLen).toString('utf8'))
const entry = header.files.dsh.files.node_modules.files['@deepseek-ai']
  .files['dsh-tool-todo'].files.lib.files['index.js']
if (!entry || entry.offset === undefined) throw new Error('dsh-tool-todo/lib/index.js not found in archive')

const fileOffset = base + Number(entry.offset)
const originalFile = buf.subarray(fileOffset, fileOffset + entry.size)
const oldDigest = crypto.createHash('sha256').update(originalFile).digest('hex')
const text = originalFile.toString('utf8')
const occurrences = (haystack, needle) => haystack.split(needle).length - 1

if (text.includes(NEW_EXPR) && !text.includes(OLD_EXPR)) {
  if (oldDigest !== entry.integrity.hash) throw new Error('file content and header integrity differ')
  console.log(JSON.stringify({ state: 'already-patched', asar, sha256: oldDigest }, null, 2))
  process.exit(0)
}
if (occurrences(text, OLD_EXPR) !== 1) {
  throw new Error(`expected exactly one original projection rule, found ${occurrences(text, OLD_EXPR)}`)
}
const replacement = NEW_EXPR.padEnd(OLD_EXPR.length, ' ')
const patchedFile = Buffer.from(text.replace(OLD_EXPR, replacement), 'utf8')
if (patchedFile.length !== originalFile.length) throw new Error('patched file changed size')
const newDigest = crypto.createHash('sha256').update(patchedFile).digest('hex')
const oldDigestCount = occurrences(buf.subarray(headerStart, headerStart + strLen).toString('utf8'), entry.integrity.hash)
if (oldDigestCount < 1) throw new Error('original integrity hash not found in header')
if (oldDigest !== entry.integrity.hash) throw new Error('original file does not match header integrity; refusing to patch')

if (check) {
  console.log(JSON.stringify({
    state: 'needs-patch', asar, fileOffset, fileSize: entry.size,
    before: OLD_EXPR, after: NEW_EXPR, oldDigest, newDigest,
  }, null, 2))
  process.exit(0)
}

// Same-size replacement: offsets and the archive header length do not move.
// Update the two copies of the file SHA-256 in the header (hash + blocks[0]).
const fd = fs.openSync(asar, 'r+')
try {
  fs.writeSync(fd, patchedFile, 0, patchedFile.length, fileOffset)
  let searchFrom = headerStart
  for (let i = 0; i < oldDigestCount; i++) {
    const at = buf.subarray(headerStart, headerStart + strLen).indexOf(entry.integrity.hash, searchFrom - headerStart)
    if (at < 0) throw new Error('integrity hash occurrence vanished while patching')
    fs.writeSync(fd, Buffer.from(newDigest, 'utf8'), 0, newDigest.length, headerStart + at)
    searchFrom = headerStart + at + newDigest.length
  }
  fs.fsyncSync(fd)
} finally {
  fs.closeSync(fd)
}

// Re-open from disk and verify both the executable code and integrity metadata.
const written = fs.readFileSync(asar)
const verify = JSON.parse(written.subarray(headerStart, headerStart + strLen).toString('utf8'))
  .files.dsh.files.node_modules.files['@deepseek-ai']
  .files['dsh-tool-todo'].files.lib.files['index.js']
const verifyFile = written.subarray(fileOffset, fileOffset + verify.size)
const verifyDigest = crypto.createHash('sha256').update(verifyFile).digest('hex')
if (!verifyFile.includes(NEW_EXPR) || verifyFile.includes(OLD_EXPR)) throw new Error('verification: patch not present')
if (verifyDigest !== verify.integrity.hash) throw new Error('verification: header hash mismatch')
console.log(JSON.stringify({ state: 'patched', asar, sha256: verifyDigest, restartRequired: true }, null, 2))
