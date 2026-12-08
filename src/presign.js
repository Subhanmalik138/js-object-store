'use strict';

const crypto = require('node:crypto');
const { accessDenied, signatureDoesNotMatch } = require('./errors');

/**
 * Presigned URLs: HMAC-SHA256 signed GET URLs with an expiry, S3 style.
 *
 * The signature covers `METHOD\n/path\n<expiry epoch seconds>` — simple,
 * auditable, and sufficient for a single-secret dev service. This is NOT
 * AWS SigV4; the canonical form is documented here and in the README so
 * clients can reproduce it.
 *
 *   GET /bucket/key?X-Amz-Algorithm=OBJECTSTORE-HMAC-SHA256
 *       &X-Amz-Date=<now epoch>&X-Amz-Expires=<seconds>
 *       &X-Amz-Signature=<hex hmac>
 *
 * The signing secret comes from the `OBJECTSTORE_SECRET` environment
 * variable. A built-in placeholder is used only when none is set, and
 * the server logs a warning in that case — never commit a real secret.
 */

const ALGORITHM = 'OBJECTSTORE-HMAC-SHA256';
const DEFAULT_SECRET = 'objectstore-dev-secret-change-me';

function stringToSign(method, pathname, expiryEpoch) {
  return `${method}\n${pathname}\n${expiryEpoch}`;
}

function computeSignature(secret, method, pathname, expiryEpoch) {
  return crypto.createHmac('sha256', secret).update(stringToSign(method, pathname, expiryEpoch)).digest('hex');
}

/**
 * Build a presigned GET URL for an object.
 * `expiresIn` is seconds from now (default 3600).
 */
function signUrl({ endpoint, bucket, key, secret, expiresIn = 3600, method = 'GET' }) {
  const secretValue = secret || DEFAULT_SECRET;
  const pathname = `/${encodeURIComponent(bucket)}/${key.split('/').map(encodeURIComponent).join('/')}`;
  const nowEpoch = Math.floor(Date.now() / 1000);
  const expiryEpoch = nowEpoch + expiresIn;
  const signature = computeSignature(secretValue, method, pathname, expiryEpoch);
  const url = new URL(`${endpoint.replace(/\/$/, '')}${pathname}`);
  url.searchParams.set('X-Amz-Algorithm', ALGORITHM);
  url.searchParams.set('X-Amz-Date', String(nowEpoch));
  url.searchParams.set('X-Amz-Expires', String(expiresIn));
  url.searchParams.set('X-Amz-Signature', signature);
  return url.toString();
}

/**
 * Verify a presigned request. Throws an S3Error on expiry or mismatch,
 * returns true when the signature is valid.
 * `url` is a WHATWG URL parsed from the request line.
 */
function verifyPresignedUrl(req, url, secret) {
  const secretValue = secret || DEFAULT_SECRET;
  const params = url.searchParams;
  const provided = params.get('X-Amz-Signature');
  const dateEpoch = Number(params.get('X-Amz-Date'));
  const expiresIn = Number(params.get('X-Amz-Expires'));
  if (!provided || !Number.isFinite(dateEpoch) || !Number.isFinite(expiresIn)) {
    throw signatureDoesNotMatch('Presigned URL is missing its signature parameters.');
  }
  const expiryEpoch = dateEpoch + expiresIn;
  if (Math.floor(Date.now() / 1000) > expiryEpoch) {
    throw accessDenied('Presigned URL has expired.');
  }
  const expected = computeSignature(secretValue, req.method, url.pathname, expiryEpoch);
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw signatureDoesNotMatch();
  }
  return true;
}

/** Adapter for the server: returns a `(req, url) => boolean` verifier. */
function createPresignVerifier(secret) {
  return (req, url) => verifyPresignedUrl(req, url, secret);
}

module.exports = {
  ALGORITHM,
  DEFAULT_SECRET,
  signUrl,
  verifyPresignedUrl,
  createPresignVerifier,
  computeSignature,
};
