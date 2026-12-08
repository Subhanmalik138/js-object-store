'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { serve } = require('../src/server');
const { signUrl } = require('../src/presign');

const BIN = path.join(__dirname, '..', 'bin', 'objectstore');

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'objstore-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Run the CLI as a subprocess against a server on `port`. Returns { code, stdout, stderr }. */
function runCli(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('cli: mb, ls, cp upload/download, rm, rb end-to-end over HTTP', async (t) => {
  const dir = tmpDir(t);
  const { server, port } = await serve({ dataDir: path.join(dir, 'data'), port: 0 });
  t.after(() => server.close());
  const env = { OBJECTSTORE_ENDPOINT: `http://127.0.0.1:${port}` };

  let r = await runCli(['mb', 'cli-bucket'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Bucket created: cli-bucket/);

  r = await runCli(['ls'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /cli-bucket/);

  const localFile = path.join(dir, 'hello.txt');
  fs.writeFileSync(localFile, 'hello from the cli');
  r = await runCli(['cp', localFile, 'objectstore://cli-bucket/docs/hello.txt'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Uploaded/);
  assert.match(r.stdout, /ETag/);

  r = await runCli(['ls', 'cli-bucket/docs'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /hello\.txt/);
  assert.match(r.stdout, /18/); // byte size

  const downloadPath = path.join(dir, 'downloaded.txt');
  r = await runCli(['cp', 'objectstore://cli-bucket/docs/hello.txt', downloadPath], env);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(fs.readFileSync(downloadPath, 'utf8'), 'hello from the cli');

  r = await runCli(['rm', 'cli-bucket/docs/hello.txt'], env);
  assert.equal(r.code, 0, r.stderr);
  r = await runCli(['ls', 'cli-bucket'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /hello\.txt/);

  r = await runCli(['rb', 'cli-bucket'], env);
  assert.equal(r.code, 0, r.stderr);
  r = await runCli(['ls'], env);
  assert.doesNotMatch(r.stdout, /cli-bucket/);
});

test('cli: presign prints a URL the server accepts', async (t) => {
  const dir = tmpDir(t);
  const secret = 'cli-test-secret';
  const { server, port } = await serve({ dataDir: path.join(dir, 'data'), port: 0, secret });
  t.after(() => server.close());
  const env = { OBJECTSTORE_ENDPOINT: `http://127.0.0.1:${port}`, OBJECTSTORE_SECRET: secret };

  await runCli(['mb', 'shared'], env);
  const localFile = path.join(dir, 'note.txt');
  fs.writeFileSync(localFile, 'presigned content');
  await runCli(['cp', localFile, 'objectstore://shared/note.txt'], env);

  const r = await runCli(['presign', 'shared/note.txt', '--expires', '300'], env);
  assert.equal(r.code, 0, r.stderr);
  const url = r.stdout.trim();
  assert.match(url, /X-Amz-Signature=/);
  const res = await fetch(url);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'presigned content');
});

test('cli: errors exit non-zero with a readable message', async (t) => {
  const dir = tmpDir(t);
  const { server, port } = await serve({ dataDir: path.join(dir, 'data'), port: 0 });
  t.after(() => server.close());
  const env = { OBJECTSTORE_ENDPOINT: `http://127.0.0.1:${port}` };

  const r = await runCli(['mb', 'UPPERCASE'], env);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /InvalidBucketName/);

  const bad = await runCli(['nonsense-command'], env);
  assert.notEqual(bad.code, 0);
  assert.match(bad.stderr, /Unknown command/);

  const help = await runCli(['--help'], env);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /Usage: objectstore/);
});

test('cli: bearer token is sent when OBJECTSTORE_TOKEN is set', async (t) => {
  const dir = tmpDir(t);
  const { server, port } = await serve({ dataDir: path.join(dir, 'data'), port: 0, token: 'tok-123' });
  t.after(() => server.close());
  const authed = { OBJECTSTORE_ENDPOINT: `http://127.0.0.1:${port}`, OBJECTSTORE_TOKEN: 'tok-123' };
  const unauthed = { OBJECTSTORE_ENDPOINT: `http://127.0.0.1:${port}` };

  const denied = await runCli(['mb', 'locked'], unauthed);
  assert.notEqual(denied.code, 0);
  assert.match(denied.stderr, /AccessDenied/);

  const ok = await runCli(['mb', 'locked'], authed);
  assert.equal(ok.code, 0, ok.stderr);
});

test('cli: serve command starts a real server', async (t) => {
  const dir = tmpDir(t);
  const child = spawn(process.execPath, [BIN, 'serve', '--port', '0', '--data', path.join(dir, 'data')], {
    env: { ...process.env, OBJECTSTORE_ENDPOINT: 'http://127.0.0.1:1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => child.kill());
  const started = await new Promise((resolve) => {
    let out = '';
    const timer = setTimeout(() => resolve({ ok: false, out }), 5000);
    child.stdout.on('data', (d) => {
      out += d;
      if (/listening on/.test(out)) {
        clearTimeout(timer);
        resolve({ ok: true, out });
      }
    });
  });
  assert.equal(started.ok, true, started.out);
  const m = /http:\/\/127\.0\.0\.1:(\d+)/.exec(started.out);
  assert.ok(m, started.out);
  const res = await fetch(`http://127.0.0.1:${m[1]}/`);
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).buckets, []);
});
