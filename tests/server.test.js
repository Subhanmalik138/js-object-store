'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { serve } = require('../src/server');
const { signUrl } = require('../src/presign');

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'objstore-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startServer(t, options = {}) {
  const { server, port } = await serve({ dataDir: path.join(tmpDir(t), 'data'), port: 0, ...options });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${port}`;
  return { base, headers: options.token ? { Authorization: `Bearer ${options.token}` } : {} };
}

test('http: bucket lifecycle and service listing', async (t) => {
  const { base, headers } = await startServer(t);
  let res = await fetch(`${base}/`, { headers });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).buckets, []);

  res = await fetch(`${base}/photos`, { method: 'PUT', headers });
  assert.equal(res.status, 201);
  assert.equal((await res.json()).bucket, 'photos');

  res = await fetch(`${base}/photos`, { method: 'PUT', headers });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error.code, 'BucketAlreadyExists');

  res = await fetch(`${base}/`, { headers });
  assert.deepEqual((await res.json()).buckets.map((b) => b.name), ['photos']);

  res = await fetch(`${base}/photos`, { method: 'DELETE', headers });
  assert.equal(res.status, 204);
  res = await fetch(`${base}/photos`, { method: 'DELETE', headers });
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error.code, 'NoSuchBucket');
});

test('http: object PUT/GET/HEAD/DELETE with metadata, ETag and content-type', async (t) => {
  const { base, headers } = await startServer(t);
  await fetch(`${base}/docs`, { method: 'PUT', headers });
  const body = Buffer.from('hello http');
  let res = await fetch(`${base}/docs/readme.txt`, {
    method: 'PUT',
    headers: { ...headers, 'Content-Type': 'text/plain', 'x-amz-meta-author': 'subhan' },
    body,
  });
  assert.equal(res.status, 200);
  const putData = await res.json();
  assert.ok(putData.etag);
  assert.ok(putData.versionId);
  assert.equal(res.headers.get('etag'), putData.etag);

  res = await fetch(`${base}/docs/readme.txt`, { headers });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/plain');
  assert.equal(res.headers.get('x-amz-meta-author'), 'subhan');
  assert.equal(res.headers.get('etag'), putData.etag);
  assert.equal(await res.text(), 'hello http');

  res = await fetch(`${base}/docs/readme.txt`, { method: 'HEAD', headers });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-length'), '10');
  assert.equal(await res.text(), '');

  res = await fetch(`${base}/docs/readme.txt`, { method: 'DELETE', headers });
  assert.equal(res.status, 200);
  res = await fetch(`${base}/docs/readme.txt`, { headers });
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error.code, 'NoSuchKey');
});

test('http: range requests return 206 with Content-Range; unsatisfiable returns 416', async (t) => {
  const { base, headers } = await startServer(t);
  await fetch(`${base}/media`, { method: 'PUT', headers });
  await fetch(`${base}/media/data.bin`, { method: 'PUT', headers, body: Buffer.from('0123456789') });

  let res = await fetch(`${base}/media/data.bin`, { headers: { ...headers, Range: 'bytes=2-5' } });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get('content-range'), 'bytes 2-5/10');
  assert.equal(await res.text(), '2345');

  res = await fetch(`${base}/media/data.bin`, { headers: { ...headers, Range: 'bytes=8-' } });
  assert.equal(res.status, 206);
  assert.equal(await res.text(), '89');

  res = await fetch(`${base}/media/data.bin`, { headers: { ...headers, Range: 'bytes=-3' } });
  assert.equal(res.status, 206);
  assert.equal(await res.text(), '789');

  res = await fetch(`${base}/media/data.bin`, { headers: { ...headers, Range: 'bytes=20-30' } });
  assert.equal(res.status, 416);
});

test('http: object listing with prefix and delimiter', async (t) => {
  const { base, headers } = await startServer(t);
  await fetch(`${base}/files`, { method: 'PUT', headers });
  for (const k of ['a/1.txt', 'a/2.txt', 'b/3.txt']) {
    await fetch(`${base}/files/${k}`, { method: 'PUT', headers, body: Buffer.from(k) });
  }
  let res = await fetch(`${base}/files?delimiter=/`, { headers });
  const data = await res.json();
  assert.deepEqual(data.contents.map((c) => c.key), []);
  assert.deepEqual(data.commonPrefixes, ['a/', 'b/']);

  res = await fetch(`${base}/files?prefix=a/`, { headers });
  const prefixed = await res.json();
  assert.deepEqual(prefixed.contents.map((c) => c.key), ['a/1.txt', 'a/2.txt']);
});

test('http: versioning end-to-end over the API', async (t) => {
  const { base, headers } = await startServer(t);
  await fetch(`${base}/ver`, { method: 'PUT', headers });
  let res = await fetch(`${base}/ver?versioning`, {
    method: 'PUT',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'Enabled' }),
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).versioning, 'Enabled');

  const put = async (text) => {
    const r = await fetch(`${base}/ver/doc.txt`, { method: 'PUT', headers, body: Buffer.from(text) });
    return (await r.json()).versionId;
  };
  const v1 = await put('one');
  await put('two');

  res = await fetch(`${base}/ver/doc.txt`, { headers });
  assert.equal(await res.text(), 'two');
  res = await fetch(`${base}/ver/doc.txt?versionId=${v1}`, { headers });
  assert.equal(await res.text(), 'one');

  res = await fetch(`${base}/ver?versions`, { headers });
  const versions = await res.json();
  assert.equal(versions.versions.length, 2);
  assert.equal(versions.versions[0].isLatest, true);

  res = await fetch(`${base}/ver/doc.txt`, { method: 'DELETE', headers });
  const del = await res.json();
  assert.equal(del.deleteMarker, true);
  res = await fetch(`${base}/ver/doc.txt`, { headers });
  assert.equal(res.status, 404);
  res = await fetch(`${base}/ver/doc.txt?versionId=${v1}`, { headers });
  assert.equal(await res.text(), 'one');
});

test('http: multipart upload end-to-end over the API', async (t) => {
  const { base, headers } = await startServer(t);
  await fetch(`${base}/multi`, { method: 'PUT', headers });

  let res = await fetch(`${base}/multi/big.bin?uploads`, { method: 'POST', headers });
  assert.equal(res.status, 200);
  const { uploadId } = await res.json();
  assert.ok(uploadId);

  const part1 = Buffer.alloc(5 * 1024 * 1024, 65);
  res = await fetch(`${base}/multi/big.bin?partNumber=1&uploadId=${uploadId}`, { method: 'PUT', headers, body: part1 });
  assert.equal(res.status, 200);
  const etag1 = (await res.json()).etag;

  const part2 = Buffer.from('tail');
  res = await fetch(`${base}/multi/big.bin?partNumber=2&uploadId=${uploadId}`, { method: 'PUT', headers, body: part2 });
  assert.equal(res.status, 200);
  const etag2 = (await res.json()).etag;

  res = await fetch(`${base}/multi/big.bin?uploadId=${uploadId}`, { headers });
  const listed = await res.json();
  assert.deepEqual(listed.parts.map((p) => p.partNumber), [1, 2]);

  res = await fetch(`${base}/multi/big.bin?uploadId=${uploadId}`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ parts: [{ partNumber: 1, etag: etag1 }, { partNumber: 2, etag: etag2 }] }),
  });
  assert.equal(res.status, 200);
  const done = await res.json();
  assert.match(done.etag, /-2"$/);
  assert.equal(done.size, 5 * 1024 * 1024 + 4);

  res = await fetch(`${base}/multi/big.bin`, { headers });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('etag'), done.etag);
  const buf = Buffer.from(await res.arrayBuffer());
  assert.equal(buf.length, 5 * 1024 * 1024 + 4);
  assert.equal(buf.subarray(5 * 1024 * 1024).toString(), 'tail');
});

test('http: aborting a multipart upload removes it', async (t) => {
  const { base, headers } = await startServer(t);
  await fetch(`${base}/multi`, { method: 'PUT', headers });
  let res = await fetch(`${base}/multi/x.bin?uploads`, { method: 'POST', headers });
  const { uploadId } = await res.json();
  res = await fetch(`${base}/multi/x.bin?uploadId=${uploadId}`, { method: 'DELETE', headers });
  assert.equal(res.status, 204);
  res = await fetch(`${base}/multi/x.bin?uploadId=${uploadId}`, { headers });
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error.code, 'NoSuchUpload');
});

test('http: presigned URL grants access without a bearer token', async (t) => {
  const secret = 'http-test-secret';
  const { base, headers } = await startServer(t, { token: 'tok-xyz', secret });
  await fetch(`${base}/shared`, { method: 'PUT', headers });
  await fetch(`${base}/shared/note.txt`, { method: 'PUT', headers, body: Buffer.from('signed content') });

  const url = signUrl({ endpoint: base, bucket: 'shared', key: 'note.txt', secret, expiresIn: 300 });
  let res = await fetch(url); // no Authorization header at all
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'signed content');

  // Tampered signature → 403.
  const bad = new URL(url);
  bad.searchParams.set('X-Amz-Signature', 'f'.repeat(64));
  res = await fetch(bad);
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error.code, 'SignatureDoesNotMatch');

  // No token and no signature → 403.
  res = await fetch(`${base}/shared/note.txt`);
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error.code, 'AccessDenied');
});

test('http: bearer token is enforced on every non-presigned request', async (t) => {
  const { base, headers } = await startServer(t, { token: 'tok-xyz' });
  let res = await fetch(`${base}/`);
  assert.equal(res.status, 403);
  res = await fetch(`${base}/`, { headers: { Authorization: 'Bearer wrong' } });
  assert.equal(res.status, 403);
  res = await fetch(`${base}/`, { headers });
  assert.equal(res.status, 200);
});

test('http: unsupported methods and malformed JSON produce clean errors', async (t) => {
  const { base, headers } = await startServer(t);
  let res = await fetch(`${base}/bkt`, { method: 'PUT', headers });
  assert.equal(res.status, 201);
  res = await fetch(`${base}/bkt?versioning`, {
    method: 'PUT',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: '{not json',
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'InvalidArgument');
  res = await fetch(`${base}/ghost-bucket`, { headers });
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error.code, 'NoSuchBucket');
});
