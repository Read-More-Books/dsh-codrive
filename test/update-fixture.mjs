// Test-only builders for the small, dependency-free GitHub source archives
// consumed by lib/update-install.js. The production downloader never invokes
// this helper; tests use it to exercise validation and rollback offline.
import { gzipSync } from 'node:zlib';

function octal(buffer, offset, length, value) {
  buffer.write(value.toString(8).padStart(length - 1, '0'), offset, length - 1, 'ascii');
  buffer[offset + length - 1] = 0;
}

function tarHeader(name, size, type, mode) {
  if (Buffer.byteLength(name, 'utf8') > 100) throw new Error('fixture name is too long for a plain ustar header');
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8');
  octal(header, 100, 8, mode);
  octal(header, 108, 8, 0);
  octal(header, 116, 8, 0);
  octal(header, 124, 12, size);
  octal(header, 136, 12, 0);
  header.fill(32, 148, 156);
  header[156] = type.charCodeAt(0);
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(sum.toString(8).padStart(6, '0'), 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 32;
  return header;
}

/** Build an uncompressed ustar archive with regular files and directories. */
export function makeTar(entries) {
  const chunks = [];
  for (const entry of entries) {
    const type = entry.type || (entry.directory ? '5' : '0');
    const data = entry.data === undefined ? Buffer.alloc(0) : Buffer.from(entry.data);
    let name = entry.name;
    if (entry.directory && !name.endsWith('/')) name += '/';
    chunks.push(tarHeader(name, type === '0' ? data.length : 0, type, entry.mode || (entry.directory ? 0o755 : 0o644)));
    if (type === '0') {
      chunks.push(data);
      const remainder = data.length % 512;
      if (remainder) chunks.push(Buffer.alloc(512 - remainder));
    }
  }
  chunks.push(Buffer.alloc(1024));
  return Buffer.concat(chunks);
}

/** Build the same top-level layout as GitHub's codeload tar.gz archive. */
export function makeUpdateArchive({ version = '9.9.9', files = {}, top = `dsh-codrive-${version}`, manifest = {} } = {}) {
  const entries = [
    { name: `${top}/`, directory: true },
    { name: `${top}/package.json`, data: JSON.stringify({ name: 'dsh-codrive', version, ...manifest }) },
    ...Object.entries(files).map(([path, data]) => ({ name: `${top}/${path}`, data })),
  ];
  return gzipSync(makeTar(entries));
}

export function archiveResponse(body, status = 200, { stream = false } = {}) {
  const source = Buffer.from(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get(name) { return String(name).toLowerCase() === 'content-length' ? String(source.length) : null; } },
    ...(stream ? {
      body: {
        getReader() {
          let offset = 0;
          return {
            async read() {
              if (offset >= source.length) return { done: true };
              const next = source.subarray(offset, offset + 37);
              offset += next.length;
              return { done: false, value: new Uint8Array(next) };
            },
            async cancel() {},
            releaseLock() {},
          };
        },
      },
    } : {}),
    async arrayBuffer() {
      return source.buffer.slice(source.byteOffset, source.byteOffset + source.byteLength);
    },
  };
}
