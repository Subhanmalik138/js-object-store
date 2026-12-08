'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { signUrl } = require('./presign');

/**
 * `objectstore` CLI — a small client over the HTTP API.
 *
 *   objectstore serve [--port 9000] [--data ./data]
 *   objectstore mb <bucket>                 create a bucket
 *   objectstore rb <bucket>                 delete an (empty) bucket
 *   objectstore ls [bucket[/prefix]]        list buckets, or objects in a bucket
 *   objectstore cp <src> <dst>              upload/download; one side is objectstore://bucket/key
 *   objectstore rm <bucket/key> [--version-id <id>]
 *   objectstore presign <bucket/key> [--expires <seconds>]
 *
 * Configuration comes from the environment:
 *   OBJECTSTORE_ENDPOINT   base URL, default http://127.0.0.1:9000
 *   OBJECTSTORE_TOKEN      bearer token, when the server requires one
 *   OBJECTSTORE_SECRET     signing secret for `presign`
 */

const CONTENT_TYPES = {
  '.txt': 'text/plain',
  '.json': 'application/json',
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.md': 'text/markdown',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
};

function endpoint() {
  return (process.env.OBJECTSTORE_ENDPOINT || 'http://127.0.0.1:9000').replace(/\/$/, '');
}

function authHeaders() {
  const token = process.env.OBJECTSTORE_TOKEN;
  return token ? { Authorization: `Bearer ${token}` } : {};
}

class CliError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CliError';
  }
}

async function request(method, urlPath, { body, headers = {} } = {}) {
  const res = await fetch(`${endpoint()}${urlPath}`, {
    method,
    headers: { ...authHeaders(), ...headers },
    body,
  });
  const buffer = Buffer.from(await res.arrayBuffer());
  const text = buffer.toString('utf8');
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    const message = data && data.error ? `${data.error.code}: ${data.error.message}` : `HTTP ${res.status}`;
    throw new CliError(message);
  }
  return { res, data, text, buffer };
}

/** Split `bucket/key...` or `objectstore://bucket/key` into [bucket, key]. */
function parseObjectRef(ref) {
  const cleaned = ref.replace(/^objectstore:\/\//, '').replace(/^s3:\/\//, '');
  const idx = cleaned.indexOf('/');
  if (idx <= 0) throw new CliError(`Expected <bucket/key>, got "${ref}"`);
  return [cleaned.slice(0, idx), cleaned.slice(idx + 1)];
}

function guessContentType(filePath) {
  return CONTENT_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

async function cmdServe(args) {
  const getArg = (name, fallback) => {
    const idx = args.indexOf(name);
    return idx !== -1 && args[idx + 1] ? args[idx + 1] : fallback;
  };
  const { serve } = require('./server');
  const port = Number(getArg('--port', process.env.PORT || '9000'));
  const dataDir = getArg('--data', process.env.OBJECTSTORE_DATA || './data');
  const { port: actual } = await serve({
    dataDir,
    port,
    token: process.env.OBJECTSTORE_TOKEN,
    secret: process.env.OBJECTSTORE_SECRET,
  });
  // eslint-disable-next-line no-console
  console.log(`objectstore listening on http://127.0.0.1:${actual} (data: ${dataDir})`);
  if (!process.env.OBJECTSTORE_TOKEN) {
    // eslint-disable-next-line no-console
    console.log('Note: no OBJECTSTORE_TOKEN set — the server is open (local-dev default).');
  }
}

async function cmdMb([bucket]) {
  if (!bucket) throw new CliError('Usage: objectstore mb <bucket>');
  await request('PUT', `/${encodeURIComponent(bucket)}`);
  // eslint-disable-next-line no-console
  console.log(`Bucket created: ${bucket}`);
}

async function cmdRb([bucket]) {
  if (!bucket) throw new CliError('Usage: objectstore rb <bucket>');
  await request('DELETE', `/${encodeURIComponent(bucket)}`);
  // eslint-disable-next-line no-console
  console.log(`Bucket deleted: ${bucket}`);
}

async function cmdLs([ref]) {
  if (!ref) {
    const { data } = await request('GET', '/');
    for (const b of data.buckets || []) {
      // eslint-disable-next-line no-console
      console.log(`${b.created.slice(0, 10)}  ${b.name}`);
    }
    return;
  }
  const [bucket, rawPrefix] = ref.includes('/') ? [ref.split('/')[0], ref.split('/').slice(1).join('/')] : [ref, ''];
  // Directory-style listing: `ls bucket/docs` lists inside `docs/`.
  const prefix = rawPrefix && !rawPrefix.endsWith('/') ? `${rawPrefix}/` : rawPrefix;
  const query = new URLSearchParams({ prefix, delimiter: '/' });
  const { data } = await request('GET', `/${encodeURIComponent(bucket)}?${query}`);
  for (const p of data.commonPrefixes || []) {
    // eslint-disable-next-line no-console
    console.log(`  PRE ${p}`);
  }
  for (const o of data.contents || []) {
    // eslint-disable-next-line no-console
    console.log(`${o.lastModified.slice(0, 19).replace('T', ' ')}  ${String(o.size).padStart(10)}  ${o.key}`);
  }
}

async function cmdCp([src, dst]) {
  if (!src || !dst) throw new CliError('Usage: objectstore cp <src> <dst>  (one side is objectstore://bucket/key)');
  const srcIsObject = src.startsWith('objectstore://') || src.startsWith('s3://');
  const dstIsObject = dst.startsWith('objectstore://') || dst.startsWith('s3://');
  if (srcIsObject === dstIsObject) {
    throw new CliError('cp needs one local path and one objectstore://bucket/key');
  }
  if (srcIsObject) {
    // Download.
    const [bucket, key] = parseObjectRef(src);
    const urlPath = `/${encodeURIComponent(bucket)}/${key.split('/').map(encodeURIComponent).join('/')}`;
    const { buffer } = await request('GET', urlPath);
    let outPath = dst;
    if (fs.existsSync(dst) && fs.statSync(dst).isDirectory()) {
      outPath = path.join(dst, path.basename(key));
    }
    await fs.promises.writeFile(outPath, buffer);
    // eslint-disable-next-line no-console
    console.log(`Downloaded ${src} -> ${outPath} (${buffer.length} bytes)`);
  } else {
    // Upload.
    const [bucket, key] = parseObjectRef(dst);
    const buffer = await fs.promises.readFile(src);
    const urlPath = `/${encodeURIComponent(bucket)}/${key.split('/').map(encodeURIComponent).join('/')}`;
    const { data } = await request('PUT', urlPath, {
      body: buffer,
      headers: { 'Content-Type': guessContentType(src) },
    });
    // eslint-disable-next-line no-console
    console.log(`Uploaded ${src} -> ${dst} (ETag ${data.etag})`);
  }
}

async function cmdRm(args) {
  const ref = args.find((a) => !a.startsWith('--'));
  if (!ref) throw new CliError('Usage: objectstore rm <bucket/key> [--version-id <id>]');
  const versionIdx = args.indexOf('--version-id');
  const versionId = versionIdx !== -1 ? args[versionIdx + 1] : null;
  const [bucket, key] = parseObjectRef(ref);
  let urlPath = `/${encodeURIComponent(bucket)}/${key.split('/').map(encodeURIComponent).join('/')}`;
  if (versionId) urlPath += `?versionId=${encodeURIComponent(versionId)}`;
  await request('DELETE', urlPath);
  // eslint-disable-next-line no-console
  console.log(`Deleted ${ref}${versionId ? ` (version ${versionId})` : ''}`);
}

async function cmdPresign(args) {
  const ref = args.find((a) => !a.startsWith('--'));
  if (!ref) throw new CliError('Usage: objectstore presign <bucket/key> [--expires <seconds>]');
  const expiresIdx = args.indexOf('--expires');
  const expiresIn = expiresIdx !== -1 ? Number(args[expiresIdx + 1]) : 3600;
  if (!Number.isFinite(expiresIn) || expiresIn <= 0) throw new CliError('--expires must be a positive number of seconds');
  const [bucket, key] = parseObjectRef(ref);
  const url = signUrl({
    endpoint: endpoint(),
    bucket,
    key,
    secret: process.env.OBJECTSTORE_SECRET,
    expiresIn,
  });
  // eslint-disable-next-line no-console
  console.log(url);
}

const COMMANDS = {
  serve: cmdServe,
  mb: cmdMb,
  rb: cmdRb,
  ls: cmdLs,
  cp: cmdCp,
  rm: cmdRm,
  presign: cmdPresign,
};

function usage() {
  return [
    'Usage: objectstore <command> [args]',
    '',
    '  serve [--port 9000] [--data ./data]   start the storage server',
    '  mb <bucket>                           create a bucket',
    '  rb <bucket>                           delete an (empty) bucket',
    '  ls [bucket[/prefix]]                  list buckets or objects',
    '  cp <src> <dst>                        upload/download (objectstore://bucket/key)',
    '  rm <bucket/key> [--version-id <id>]   delete an object',
    '  presign <bucket/key> [--expires N]    print a signed GET URL',
    '',
    'Env: OBJECTSTORE_ENDPOINT, OBJECTSTORE_TOKEN, OBJECTSTORE_SECRET, OBJECTSTORE_DATA',
  ].join('\n');
}

async function main(argv) {
  const [command, ...args] = argv;
  if (!command || command === '--help' || command === '-h') {
    // eslint-disable-next-line no-console
    console.log(usage());
    return 0;
  }
  const fn = COMMANDS[command];
  if (!fn) throw new CliError(`Unknown command "${command}".\n${usage()}`);
  await fn(args);
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    // eslint-disable-next-line no-console
    console.error(`objectstore: ${err.message}`);
    process.exit(1);
  });
}

module.exports = { main, usage, parseObjectRef, CliError };
