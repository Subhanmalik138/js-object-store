'use strict';

/**
 * ObjectStore — an S3-lite object storage service in zero-dependency Node.js.
 *
 * Library entry point. The HTTP server lives in server.js, the storage
 * engine in store.js, presigned URLs in presign.js, auth in auth.js,
 * and the CLI client in cli.js.
 */
const { ObjectStore, MIN_PART_SIZE } = require('./store');
const { createServer, serve } = require('./server');
const { signUrl, verifyPresignedUrl, createPresignVerifier } = require('./presign');
const { createAuth } = require('./auth');
const { S3Error } = require('./errors');

module.exports = {
  ObjectStore,
  MIN_PART_SIZE,
  createServer,
  serve,
  signUrl,
  verifyPresignedUrl,
  createPresignVerifier,
  createAuth,
  S3Error,
};
