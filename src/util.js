'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

/** Hex MD5 digest of a Buffer. Used for ETags. */
function md5Hex(buffer) {
  return crypto.createHash('md5').update(buffer).digest('hex');
}

/** S3-style quoted ETag for a whole object. */
function etag(buffer) {
  return `"${md5Hex(buffer)}"`;
}

/**
 * S3 multipart ETag: MD5 of the concatenated binary MD5s of the parts,
 * followed by `-<part count>`.
 */
function multipartEtag(partMd5HexList) {
  const combined = Buffer.concat(partMd5HexList.map((hex) => Buffer.from(hex, 'hex')));
  return `"${md5Hex(combined)}-${partMd5HexList.length}"`;
}

/** Random version/upload id: `v-` + 16 hex chars (64 bits of entropy). */
function randomId(prefix) {
  return `${prefix}-${crypto.randomBytes(8).toString('hex')}`;
}

function nowIso() {
  return new Date().toISOString();
}

/**
 * Write a file atomically: write to a temp file in the same directory,
 * fsync it, then rename over the target. A crash mid-write leaves either
 * the old file or the new file — never a torn half-written one.
 */
async function atomicWriteFile(filePath, data) {
  const dir = path.dirname(filePath);
  await fs.promises.mkdir(dir, { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const handle = await fs.promises.open(tmp, 'w');
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.promises.rename(tmp, filePath);
}

/** Encode each path segment of an object key so it is safe on disk. */
function encodeKeySegments(key) {
  return key.split('/').map((seg) => encodeURIComponent(seg));
}

/**
 * Parse a `Range: bytes=start-end` header against a body of `size` bytes.
 * Returns `{ start, end }` (inclusive) or `null` when unsatisfiable.
 * Supports `bytes=START-`, `bytes=-SUFFIX` and `bytes=START-END`.
 */
function parseRange(header, size) {
  if (!header || typeof header !== 'string') return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  let start;
  let end;
  if (m[1] === '' && m[2] === '') return null;
  if (m[1] === '') {
    // Suffix range: last N bytes.
    const suffix = Number(m[2]);
    if (!Number.isFinite(suffix) || suffix === 0) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Number(m[2]);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) return null;
  if (start >= size) return null;
  end = Math.min(end, size - 1);
  return { start, end };
}

module.exports = {
  md5Hex,
  etag,
  multipartEtag,
  randomId,
  nowIso,
  atomicWriteFile,
  encodeKeySegments,
  parseRange,
};
