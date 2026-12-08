'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ObjectStore, MIN_PART_SIZE } = require('../src/store');
const { multipartEtag, md5Hex } = require('../src/util');

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'objstore-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Deterministic pseudo-random buffer of `size` bytes (seeded by index). */
function bigBuffer(size, seed = 0) {
  const buf = Buffer.alloc(size);
  for (let i = 0; i < size; i++) buf[i] = (i + seed * 7) % 256;
  return buf;
}

async function setup(t) {
  const store = await new ObjectStore(tmpDir(t)).load();
  await store.createBucket('multi');
  return store;
}

test('multipart: initiate returns an upload id; listParts starts empty', async (t) => {
  const store = await setup(t);
  const up = await store.initiateMultipart('multi', 'big.bin', { contentType: 'application/octet-stream' });
  assert.ok(up.uploadId.startsWith('up-'));
  assert.equal(up.bucket, 'multi');
  assert.equal(up.key, 'big.bin');
  const listed = store.listParts('multi', 'big.bin', up.uploadId);
  assert.deepEqual(listed.parts, []);
  await assert.rejects(
    () => store.initiateMultipart('ghost', 'k', {}),
    (e) => e.code === 'NoSuchBucket',
  );
});

test('multipart: upload parts, list them, complete assembles bytes + S3 etag', async (t) => {
  const store = await setup(t);
  const up = await store.initiateMultipart('multi', 'big.bin');
  const p1 = bigBuffer(MIN_PART_SIZE, 1);
  const p2 = bigBuffer(12345, 2);
  const r1 = await store.uploadPart('multi', 'big.bin', up.uploadId, 1, p1);
  const r2 = await store.uploadPart('multi', 'big.bin', up.uploadId, 2, p2);
  assert.equal(r1.size, MIN_PART_SIZE);
  assert.equal(r2.size, 12345);

  const listed = store.listParts('multi', 'big.bin', up.uploadId);
  assert.deepEqual(listed.parts.map((p) => p.partNumber), [1, 2]);
  assert.equal(listed.parts[0].etag, r1.etag);

  const done = await store.completeMultipart('multi', 'big.bin', up.uploadId, [
    { partNumber: 1, etag: r1.etag },
    { partNumber: 2, etag: r2.etag },
  ]);
  assert.equal(done.size, MIN_PART_SIZE + 12345);
  const expectedEtag = multipartEtag([md5Hex(p1), md5Hex(p2)]);
  assert.equal(done.etag, expectedEtag);
  assert.match(done.etag, /-2"$/); // multipart etag ends with the part count

  const { entry, buffer } = await store.getObject('multi', 'big.bin');
  assert.equal(entry.etag, expectedEtag);
  assert.equal(buffer.length, MIN_PART_SIZE + 12345);
  assert.ok(buffer.equals(Buffer.concat([p1, p2])));
});

test('multipart: re-uploading a part number replaces it', async (t) => {
  const store = await setup(t);
  const up = await store.initiateMultipart('multi', 'f.bin');
  await store.uploadPart('multi', 'f.bin', up.uploadId, 1, bigBuffer(MIN_PART_SIZE, 1));
  const replacement = bigBuffer(MIN_PART_SIZE, 9);
  const r = await store.uploadPart('multi', 'f.bin', up.uploadId, 1, replacement);
  const listed = store.listParts('multi', 'f.bin', up.uploadId);
  assert.equal(listed.parts.length, 1);
  assert.equal(listed.parts[0].etag, r.etag);
  const done = await store.completeMultipart('multi', 'f.bin', up.uploadId, [{ partNumber: 1, etag: r.etag }]);
  assert.equal(done.size, MIN_PART_SIZE);
  const { buffer } = await store.getObject('multi', 'f.bin');
  assert.ok(buffer.equals(replacement));
});

test('multipart: non-final part under 5 MiB is rejected at completion', async (t) => {
  const store = await setup(t);
  const up = await store.initiateMultipart('multi', 'small.bin');
  const r1 = await store.uploadPart('multi', 'small.bin', up.uploadId, 1, Buffer.from('tiny'));
  await store.uploadPart('multi', 'small.bin', up.uploadId, 2, Buffer.from('last'));
  await assert.rejects(
    () => store.completeMultipart('multi', 'small.bin', up.uploadId, [
      { partNumber: 1, etag: r1.etag },
      { partNumber: 2 },
    ]),
    (e) => e.code === 'EntityTooSmall',
  );
});

test('multipart: complete validates etags, part presence, duplicates', async (t) => {
  const store = await setup(t);
  const up = await store.initiateMultipart('multi', 'v.bin');
  const r1 = await store.uploadPart('multi', 'v.bin', up.uploadId, 1, bigBuffer(MIN_PART_SIZE, 3));
  await store.uploadPart('multi', 'v.bin', up.uploadId, 2, Buffer.from('tail'));
  // Wrong etag.
  await assert.rejects(
    () => store.completeMultipart('multi', 'v.bin', up.uploadId, [
      { partNumber: 1, etag: '"00000000000000000000000000000000"' },
      { partNumber: 2 },
    ]),
    (e) => e.code === 'InvalidPart',
  );
  // Missing part.
  await assert.rejects(
    () => store.completeMultipart('multi', 'v.bin', up.uploadId, [
      { partNumber: 1, etag: r1.etag },
      { partNumber: 3 },
    ]),
    (e) => e.code === 'InvalidPart',
  );
  // Duplicate part number.
  await assert.rejects(
    () => store.completeMultipart('multi', 'v.bin', up.uploadId, [
      { partNumber: 1, etag: r1.etag },
      { partNumber: 1, etag: r1.etag },
    ]),
    (e) => e.code === 'InvalidPart',
  );
  // Empty parts list.
  await assert.rejects(
    () => store.completeMultipart('multi', 'v.bin', up.uploadId, []),
    (e) => e.code === 'InvalidArgument',
  );
});

test('multipart: abort deletes part files and the upload record', async (t) => {
  const dir = tmpDir(t);
  const store = await new ObjectStore(dir).load();
  await store.createBucket('multi');
  const up = await store.initiateMultipart('multi', 'gone.bin');
  await store.uploadPart('multi', 'gone.bin', up.uploadId, 1, bigBuffer(MIN_PART_SIZE, 5));
  const partPath = path.join(dir, 'uploads', up.uploadId, 'part-1.bin');
  assert.ok(fs.existsSync(partPath));
  await store.abortMultipart('multi', 'gone.bin', up.uploadId);
  assert.ok(!fs.existsSync(partPath));
  assert.throws(() => store.listParts('multi', 'gone.bin', up.uploadId), (e) => e.code === 'NoSuchUpload');
  await assert.rejects(() => store.getObject('multi', 'gone.bin'), (e) => e.code === 'NoSuchKey');
});

test('multipart: operations on an unknown upload id fail with NoSuchUpload', async (t) => {
  const store = await setup(t);
  await assert.rejects(
    () => store.uploadPart('multi', 'k', 'up-deadbeef', 1, Buffer.from('x')),
    (e) => e.code === 'NoSuchUpload',
  );
  assert.throws(() => store.listParts('multi', 'k', 'up-deadbeef'), (e) => e.code === 'NoSuchUpload');
  await assert.rejects(
    () => store.completeMultipart('multi', 'k', 'up-deadbeef', [{ partNumber: 1 }]),
    (e) => e.code === 'NoSuchUpload',
  );
  await assert.rejects(() => store.abortMultipart('multi', 'k', 'up-deadbeef'), (e) => e.code === 'NoSuchUpload');
});

test('multipart: invalid part numbers are rejected', async (t) => {
  const store = await setup(t);
  const up = await store.initiateMultipart('multi', 'k.bin');
  for (const bad of [0, -1, 10001, 1.5, NaN]) {
    await assert.rejects(
      () => store.uploadPart('multi', 'k.bin', up.uploadId, bad, Buffer.from('x')),
      (e) => e.code === 'InvalidArgument',
    );
  }
});

test('multipart: completed upload is a versioned object when versioning is on', async (t) => {
  const store = await setup(t);
  await store.setVersioning('multi', 'Enabled');
  const up = await store.initiateMultipart('multi', 'ver.bin');
  const r1 = await store.uploadPart('multi', 'ver.bin', up.uploadId, 1, bigBuffer(MIN_PART_SIZE, 4));
  await store.uploadPart('multi', 'ver.bin', up.uploadId, 2, Buffer.from('end'));
  await store.completeMultipart('multi', 'ver.bin', up.uploadId, [{ partNumber: 1, etag: r1.etag }, { partNumber: 2 }]);
  const up2 = await store.initiateMultipart('multi', 'ver.bin');
  const r2 = await store.uploadPart('multi', 'ver.bin', up2.uploadId, 1, bigBuffer(MIN_PART_SIZE, 6));
  await store.completeMultipart('multi', 'ver.bin', up2.uploadId, [{ partNumber: 1, etag: r2.etag }]);
  assert.equal(store.listVersions('multi').versions.length, 2);
});

test('util: multipartEtag matches the S3 formula', () => {
  const parts = [crypto.randomBytes(16).toString('hex'), crypto.randomBytes(16).toString('hex')];
  const combined = Buffer.concat(parts.map((h) => Buffer.from(h, 'hex')));
  const expected = `"${crypto.createHash('md5').update(combined).digest('hex')}-2"`;
  assert.equal(multipartEtag(parts), expected);
});
