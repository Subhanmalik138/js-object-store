'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ObjectStore } = require('../src/store');

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'objstore-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('buckets: create, list, duplicate rejected, delete, invalid names rejected', async (t) => {
  const store = await new ObjectStore(tmpDir(t)).load();
  assert.deepEqual(store.listBuckets(), []);
  const b = await store.createBucket('photos');
  assert.equal(b.name, 'photos');
  assert.equal(b.versioning, 'Suspended');
  assert.deepEqual(store.listBuckets().map((x) => x.name), ['photos']);
  await assert.rejects(() => store.createBucket('photos'), (e) => e.code === 'BucketAlreadyExists');
  await assert.rejects(() => store.createBucket('UPPER'), (e) => e.code === 'InvalidBucketName');
  await assert.rejects(() => store.createBucket('ab'), (e) => e.code === 'InvalidBucketName');
  await assert.rejects(() => store.createBucket('bad..name'), (e) => e.code === 'InvalidBucketName');
  await store.deleteBucket('photos');
  assert.deepEqual(store.listBuckets(), []);
  await assert.rejects(() => store.deleteBucket('photos'), (e) => e.code === 'NoSuchBucket');
});

test('buckets: deleting a non-empty bucket is rejected', async (t) => {
  const store = await new ObjectStore(tmpDir(t)).load();
  await store.createBucket('buck');
  await store.putObject('buck', 'k.txt', Buffer.from('hi'));
  await assert.rejects(() => store.deleteBucket('buck'), (e) => e.code === 'BucketNotEmpty');
});

test('objects: put/get/head round trip with metadata and ETag', async (t) => {
  const store = await new ObjectStore(tmpDir(t)).load();
  await store.createBucket('docs');
  const entry = await store.putObject('docs', 'a/b.txt', Buffer.from('hello world'), {
    contentType: 'text/plain',
    metadata: { author: 'subhan' },
  });
  assert.equal(entry.size, 11);
  assert.equal(entry.etag, '"5eb63bbbe01eeed093cb22bb8f5acdc3"'); // md5("hello world")
  assert.equal(entry.contentType, 'text/plain');
  assert.deepEqual(entry.metadata, { author: 'subhan' });

  const { entry: got, buffer } = await store.getObject('docs', 'a/b.txt');
  assert.equal(buffer.toString(), 'hello world');
  assert.equal(got.versionId, entry.versionId);

  const head = store.headObject('docs', 'a/b.txt');
  assert.equal(head.size, 11);
  assert.equal(head.metadata.author, 'subhan');
});

test('objects: put overwrites when versioning is suspended', async (t) => {
  const store = await new ObjectStore(tmpDir(t)).load();
  await store.createBucket('buck');
  const v1 = await store.putObject('buck', 'k', Buffer.from('one'));
  const v2 = await store.putObject('buck', 'k', Buffer.from('two'));
  assert.notEqual(v1.versionId, v2.versionId);
  const { buffer } = await store.getObject('buck', 'k');
  assert.equal(buffer.toString(), 'two');
});

test('objects: missing bucket/key errors carry S3 codes', async (t) => {
  const store = await new ObjectStore(tmpDir(t)).load();
  await assert.rejects(() => store.putObject('nope', 'k', Buffer.from('x')), (e) => e.code === 'NoSuchBucket');
  await store.createBucket('buck');
  await assert.rejects(() => store.getObject('buck', 'missing'), (e) => e.code === 'NoSuchKey');
  await assert.rejects(() => store.deleteObject('buck', 'missing'), (e) => e.code === 'NoSuchKey');
  assert.throws(() => store.headObject('buck', 'missing'), (e) => e.code === 'NoSuchKey');
});

test('objects: delete removes the object and its bytes', async (t) => {
  const store = await new ObjectStore(tmpDir(t)).load();
  await store.createBucket('buck');
  await store.putObject('buck', 'k', Buffer.from('data'));
  await store.deleteObject('buck', 'k');
  await assert.rejects(() => store.getObject('buck', 'k'), (e) => e.code === 'NoSuchKey');
  assert.deepEqual(store.listObjects('buck').contents, []);
});

test('listing: prefix filter and delimiter grouping (directory-style)', async (t) => {
  const store = await new ObjectStore(tmpDir(t)).load();
  await store.createBucket('buck');
  for (const k of ['a/1.txt', 'a/2.txt', 'a/sub/3.txt', 'b/4.txt', 'top.txt']) {
    await store.putObject('buck', k, Buffer.from(k));
  }
  const all = store.listObjects('buck');
  assert.equal(all.contents.length, 5);

  const pref = store.listObjects('buck', { prefix: 'a/' });
  assert.deepEqual(pref.contents.map((c) => c.key), ['a/1.txt', 'a/2.txt', 'a/sub/3.txt']);

  const grouped = store.listObjects('buck', { delimiter: '/' });
  assert.deepEqual(grouped.contents.map((c) => c.key), ['top.txt']);
  assert.deepEqual(grouped.commonPrefixes, ['a/', 'b/']);

  const nested = store.listObjects('buck', { prefix: 'a/', delimiter: '/' });
  assert.deepEqual(nested.contents.map((c) => c.key), ['a/1.txt', 'a/2.txt']);
  assert.deepEqual(nested.commonPrefixes, ['a/sub/']);
});

test('listing: maxKeys pagination with marker', async (t) => {
  const store = await new ObjectStore(tmpDir(t)).load();
  await store.createBucket('buck');
  for (let i = 0; i < 5; i++) await store.putObject('buck', `k${i}`, Buffer.from('x'));
  const page1 = store.listObjects('buck', { maxKeys: 2 });
  assert.equal(page1.contents.length, 2);
  assert.equal(page1.isTruncated, true);
  assert.equal(page1.nextMarker, 'k1');
  const page2 = store.listObjects('buck', { maxKeys: 2, marker: page1.nextMarker });
  assert.deepEqual(page2.contents.map((c) => c.key), ['k2', 'k3']);
  assert.equal(page2.isTruncated, true);
  const page3 = store.listObjects('buck', { maxKeys: 2, marker: page2.nextMarker });
  assert.deepEqual(page3.contents.map((c) => c.key), ['k4']);
  assert.equal(page3.isTruncated, false);
});

test('persistence: manifest + data survive a reload', async (t) => {
  const dir = tmpDir(t);
  const s1 = await new ObjectStore(dir).load();
  await s1.createBucket('keep');
  await s1.putObject('keep', 'deep/nested/file.bin', Buffer.from('persist me'), { contentType: 'application/octet-stream' });

  const s2 = await new ObjectStore(dir).load();
  assert.deepEqual(s2.listBuckets().map((b) => b.name), ['keep']);
  const { buffer } = await s2.getObject('keep', 'deep/nested/file.bin');
  assert.equal(buffer.toString(), 'persist me');
  assert.equal(s2.listObjects('keep').contents[0].key, 'deep/nested/file.bin');
});
