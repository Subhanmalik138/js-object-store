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

test('versioning: enable/suspend round trip, invalid status rejected', async (t) => {
  const store = await new ObjectStore(tmpDir(t)).load();
  await store.createBucket('ver');
  assert.equal(store.getBucketVersioning('ver'), 'Suspended');
  assert.equal(await store.setVersioning('ver', 'Enabled'), 'Enabled');
  assert.equal(store.getBucketVersioning('ver'), 'Enabled');
  assert.equal(await store.setVersioning('ver', 'Suspended'), 'Suspended');
  await assert.rejects(() => store.setVersioning('ver', 'On'), (e) => e.code === 'InvalidArgument');
  await assert.rejects(() => store.setVersioning('ghost', 'Enabled'), (e) => e.code === 'NoSuchBucket');
});

test('versioning: PUT appends versions; GET defaults to latest, versionId fetches old', async (t) => {
  const store = await new ObjectStore(tmpDir(t)).load();
  await store.createBucket('ver');
  await store.setVersioning('ver', 'Enabled');
  const v1 = await store.putObject('ver', 'doc.txt', Buffer.from('first'));
  const v2 = await store.putObject('ver', 'doc.txt', Buffer.from('second'));
  const v3 = await store.putObject('ver', 'doc.txt', Buffer.from('third'));
  assert.notEqual(v1.versionId, v2.versionId);
  assert.notEqual(v2.versionId, v3.versionId);

  const latest = await store.getObject('ver', 'doc.txt');
  assert.equal(latest.buffer.toString(), 'third');
  const old = await store.getObject('ver', 'doc.txt', { versionId: v1.versionId });
  assert.equal(old.buffer.toString(), 'first');
  const mid = await store.getObject('ver', 'doc.txt', { versionId: v2.versionId });
  assert.equal(mid.buffer.toString(), 'second');
  await assert.rejects(
    () => store.getObject('ver', 'doc.txt', { versionId: 'v-deadbeef' }),
    (e) => e.code === 'NoSuchKey',
  );
});

test('versioning: listVersions shows newest first with isLatest flags', async (t) => {
  const store = await new ObjectStore(tmpDir(t)).load();
  await store.createBucket('ver');
  await store.setVersioning('ver', 'Enabled');
  const v1 = await store.putObject('ver', 'a.txt', Buffer.from('1'));
  const v2 = await store.putObject('ver', 'a.txt', Buffer.from('2'));
  await store.putObject('ver', 'b.txt', Buffer.from('x'));

  const list = store.listVersions('ver');
  assert.equal(list.versions.length, 3);
  const aVersions = list.versions.filter((v) => v.key === 'a.txt');
  assert.equal(aVersions[0].versionId, v2.versionId);
  assert.equal(aVersions[0].isLatest, true);
  assert.equal(aVersions[1].versionId, v1.versionId);
  assert.equal(aVersions[1].isLatest, false);

  const prefixed = store.listVersions('ver', { prefix: 'a.' });
  assert.equal(prefixed.versions.length, 2);
});

test('versioning: delete without versionId adds a delete marker; old versions survive', async (t) => {
  const store = await new ObjectStore(tmpDir(t)).load();
  await store.createBucket('ver');
  await store.setVersioning('ver', 'Enabled');
  const v1 = await store.putObject('ver', 'doc.txt', Buffer.from('keep me'));
  await store.putObject('ver', 'doc.txt', Buffer.from('newer'));

  const del = await store.deleteObject('ver', 'doc.txt');
  assert.equal(del.deleteMarker, true);
  assert.ok(del.versionId);

  // Latest reads as deleted…
  await assert.rejects(() => store.getObject('ver', 'doc.txt'), (e) => e.code === 'NoSuchKey');
  // …but the object is hidden from listings, not gone.
  assert.deepEqual(store.listObjects('ver').contents, []);
  // …and the old version is still retrievable by id.
  const old = await store.getObject('ver', 'doc.txt', { versionId: v1.versionId });
  assert.equal(old.buffer.toString(), 'keep me');

  const list = store.listVersions('ver');
  assert.equal(list.versions.length, 3);
  assert.equal(list.versions[0].isDeleteMarker, true);
  assert.equal(list.versions[0].isLatest, true);
});

test('versioning: deleting the delete marker resurrects the object', async (t) => {
  const store = await new ObjectStore(tmpDir(t)).load();
  await store.createBucket('ver');
  await store.setVersioning('ver', 'Enabled');
  await store.putObject('ver', 'doc.txt', Buffer.from('alive'));
  const del = await store.deleteObject('ver', 'doc.txt');
  await assert.rejects(() => store.getObject('ver', 'doc.txt'), (e) => e.code === 'NoSuchKey');
  await store.deleteObject('ver', 'doc.txt', { versionId: del.versionId });
  const { buffer } = await store.getObject('ver', 'doc.txt');
  assert.equal(buffer.toString(), 'alive');
});

test('versioning: deleting one version by id leaves the others', async (t) => {
  const store = await new ObjectStore(tmpDir(t)).load();
  await store.createBucket('ver');
  await store.setVersioning('ver', 'Enabled');
  const v1 = await store.putObject('ver', 'doc.txt', Buffer.from('one'));
  await store.putObject('ver', 'doc.txt', Buffer.from('two'));
  await store.deleteObject('ver', 'doc.txt', { versionId: v1.versionId });
  await assert.rejects(
    () => store.getObject('ver', 'doc.txt', { versionId: v1.versionId }),
    (e) => e.code === 'NoSuchKey',
  );
  const { buffer } = await store.getObject('ver', 'doc.txt');
  assert.equal(buffer.toString(), 'two');
  assert.equal(store.listVersions('ver').versions.length, 1);
});

test('versioning: PUT after a delete marker creates a new live version', async (t) => {
  const store = await new ObjectStore(tmpDir(t)).load();
  await store.createBucket('ver');
  await store.setVersioning('ver', 'Enabled');
  await store.putObject('ver', 'doc.txt', Buffer.from('v1'));
  await store.deleteObject('ver', 'doc.txt');
  await store.putObject('ver', 'doc.txt', Buffer.from('v2'));
  const { buffer } = await store.getObject('ver', 'doc.txt');
  assert.equal(buffer.toString(), 'v2');
});
