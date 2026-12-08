'use strict';

const crypto = require('node:crypto');
const { accessDenied } = require('./errors');

/**
 * Admin auth: a single static bearer token, from the
 * `OBJECTSTORE_TOKEN` environment variable.
 *
 * When a token is configured, every request except a valid presigned
 * GET must carry `Authorization: Bearer <token>`. When no token is
 * configured the server is open (local-dev default) — the CLI and the
 * README both say so plainly. No token is ever committed to the repo.
 */

/** Returns a `(req) => void` guard that throws AccessDenied on failure. */
function createAuth(expectedToken) {
  return (req) => {
    const header = req.headers.authorization || '';
    const provided = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
    const a = Buffer.from(provided, 'utf8');
    const b = Buffer.from(expectedToken, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw accessDenied('Missing or invalid bearer token.');
    }
  };
}

module.exports = { createAuth };
