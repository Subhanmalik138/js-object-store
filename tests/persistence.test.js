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

test('persistence: restart reloads buckets, objects, versioning and uploads', async (t) => {
  const dir = tmpDir(t);
  const s1 = await new ObjectStore(dir).load();
  await s1.createBucket('keep');
  await s1.setVersioning('keep', 'Enabled');
  await s1.putObject('keep', 'a.txt', Buffer.from('v1'));
  await s1.putObject('keep', 'a.txt', Buffer.from('v2'));
  const up = await s1.initiateMultipart('keep', 'big.bin');
  await s1.uploadPart('keep', 'big.bin', up.uploadId, 1, Buffer.alloc(5 * 1024 * 1024, 7));

  // Simulate a server restart: fresh instance over the same data dir.
  const s2 = await new ObjectStore(dir).load();
  assert.deepEqual(s2.listBuckets().map((b) => b.name), ['keep']);
  assert.equal(s2.getBucketVersioning('keep'), 'Enabled');
  assert.equal(s2.listVersions('keep').versions.length, 2);
  const { buffer } = await s2.getObject('keep', 'a.txt');
  assert.equal(buffer.toString(), 'v2');
  // The in-flight multipart upload survives the restart too.
  const parts = s2.listParts('keep', 'big.bin', up.uploadId);
  assert.equal(parts.parts.length, 1);
  assert.equal(parts.parts[0].size, 5 * 1024 * 1024);
  assert.deepEqual(s2.recovery, {
    orphanedVersionsDropped: 0,
    orphanedFilesRemoved: 0,
    recoveredFromBackup: false,
  });
});

test('persistence: orphaned data files are pruned on load', async (t) => {
  const dir = tmpDir(t);
  const s1 = await new ObjectStore(dir).load();
  await s1.createBucket('keep');
  await s1.putObject('keep', 'real.txt', Buffer.from('real'));
  // A file written by a crashed PUT that never made it into the manifest.
  const orphanDir = path.join(dir, 'objects', 'keep', 'ghost');
  fs.mkdirSync(orphanDir, { recursive: true });
  const orphanFile = path.join(orphanDir, 'v-deadbeef.bin');
  fs.writeFileSync(orphanFile, 'orphan');

  const s2 = await new ObjectStore(dir).load();
  assert.equal(s2.recovery.orphanedFilesRemoved, 1);
  assert.ok(!fs.existsSync(orphanFile));
  const { buffer } = await s2.getObject('keep', 'real.txt');
  assert.equal(buffer.toString(), 'real');
});

test('persistence: corrupt manifest falls back to the backup copy', async (t) => {
  const dir = tmpDir(t);
  const s1 = await new ObjectStore(dir).load();
  await s1.createBucket('keep');
  await s1.putObject('keep', 'one.txt', Buffer.from('first')); // creates .bak with bucket only
  await s1.putObject('keep', 'two.txt', Buffer.from('second')); // .bak now has one.txt
  assert.ok(fs.existsSync(path.join(dir, 'manifest.json.bak')));

  // Simulate a torn write: corrupt the live manifest.
  fs.writeFileSync(path.join(dir, 'manifest.json'), '{"buckets": {"keep": BROKEN');

  const s2 = await new ObjectStore(dir).load();
  assert.equal(s2.recovery.recoveredFromBackup, true);
  assert.deepEqual(s2.listBuckets().map((b) => b.name), ['keep']);
  // Backup state: one.txt present (two.txt was only in the torn manifest).
  const { buffer } = await s2.getObject('keep', 'one.txt');
  assert.equal(buffer.toString(), 'first');
  await assert.rejects(() => s2.getObject('keep', 'two.txt'), (e) => e.code === 'NoSuchKey');
});

test('persistence: manifest write is atomic (no .tmp files left behind)', async (t) => {
  const dir = tmpDir(t);
  const s1 = await new ObjectStore(dir).load();
  await s1.createBucket('keep');
  for (let i = 0; i < 5; i++) await s1.putObject('keep', `k${i}`, Buffer.from(`v${i}`));
  const leftovers = fs.readdirSync(dir).filter((f) => f.includes('.tmp-'));
  assert.deepEqual(leftovers, []);
  assert.ok(fs.existsSync(path.join(dir, 'manifest.json')));
});
