'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { signUrl, verifyPresignedUrl, computeSignature } = require('../src/presign');
const { createAuth } = require('../src/auth');

const SECRET = 'test-secret-do-not-use';
const ENDPOINT = 'http://127.0.0.1:9000';

function fakeReq(method, urlString) {
  const url = new URL(urlString);
  return { req: { method }, url };
}

test('presign: sign then verify round-trips', () => {
  const signed = signUrl({ endpoint: ENDPOINT, bucket: 'photos', key: 'a/b.jpg', secret: SECRET, expiresIn: 600 });
  const { req, url } = fakeReq('GET', signed);
  assert.equal(verifyPresignedUrl(req, url, SECRET), true);
  assert.equal(url.searchParams.get('X-Amz-Algorithm'), 'OBJECTSTORE-HMAC-SHA256');
  assert.equal(url.searchParams.get('X-Amz-Expires'), '600');
});

test('presign: tampered signature is rejected', () => {
  const signed = signUrl({ endpoint: ENDPOINT, bucket: 'photos', key: 'a/b.jpg', secret: SECRET });
  const url = new URL(signed);
  url.searchParams.set('X-Amz-Signature', '0'.repeat(64));
  assert.throws(() => verifyPresignedUrl({ method: 'GET' }, url, SECRET), (e) => e.code === 'SignatureDoesNotMatch');
});

test('presign: wrong secret is rejected', () => {
  const signed = signUrl({ endpoint: ENDPOINT, bucket: 'photos', key: 'a/b.jpg', secret: SECRET });
  const { req, url } = fakeReq('GET', signed);
  assert.throws(() => verifyPresignedUrl(req, url, 'a-different-secret'), (e) => e.code === 'SignatureDoesNotMatch');
});

test('presign: tampered key is rejected (signature covers the path)', () => {
  const signed = signUrl({ endpoint: ENDPOINT, bucket: 'photos', key: 'a/b.jpg', secret: SECRET });
  const url = new URL(signed.replace('/a/b.jpg', '/a/c.jpg'));
  assert.throws(() => verifyPresignedUrl({ method: 'GET' }, url, SECRET), (e) => e.code === 'SignatureDoesNotMatch');
});

test('presign: expired URL is rejected with AccessDenied', () => {
  const now = Math.floor(Date.now() / 1000);
  const expiryEpoch = now - 10; // already past
  const pathname = '/photos/a.jpg';
  const sig = computeSignature(SECRET, 'GET', pathname, expiryEpoch);
  const url = new URL(`${ENDPOINT}${pathname}`);
  url.searchParams.set('X-Amz-Algorithm', 'OBJECTSTORE-HMAC-SHA256');
  url.searchParams.set('X-Amz-Date', String(now - 3700));
  url.searchParams.set('X-Amz-Expires', '3600');
  url.searchParams.set('X-Amz-Signature', sig);
  assert.throws(
    () => verifyPresignedUrl({ method: 'GET' }, url, SECRET),
    (e) => e.code === 'AccessDenied' && /expired/.test(e.message),
  );
});

test('presign: missing signature parameters are rejected', () => {
  const url = new URL(`${ENDPOINT}/photos/a.jpg`);
  assert.throws(() => verifyPresignedUrl({ method: 'GET' }, url, SECRET), (e) => e.code === 'SignatureDoesNotMatch');
});

test('presign: signature is bound to the HTTP method', () => {
  const signed = signUrl({ endpoint: ENDPOINT, bucket: 'photos', key: 'a.jpg', secret: SECRET });
  const { url } = fakeReq('GET', signed);
  assert.throws(() => verifyPresignedUrl({ method: 'PUT' }, url, SECRET), (e) => e.code === 'SignatureDoesNotMatch');
});

test('auth: correct bearer token passes, missing/wrong token fails', () => {
  const guard = createAuth('s3cr3t-token');
  assert.doesNotThrow(() => guard({ headers: { authorization: 'Bearer s3cr3t-token' } }));
  assert.throws(() => guard({ headers: {} }), (e) => e.code === 'AccessDenied');
  assert.throws(() => guard({ headers: { authorization: 'Bearer wrong' } }), (e) => e.code === 'AccessDenied');
  assert.throws(() => guard({ headers: { authorization: 'Basic abc' } }), (e) => e.code === 'AccessDenied');
  // Near-miss tokens must not pass (constant-time compare, length checked).
  assert.throws(() => guard({ headers: { authorization: 'Bearer s3cr3t-token!' } }), (e) => e.code === 'AccessDenied');
});
