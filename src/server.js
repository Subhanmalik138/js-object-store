'use strict';

const http = require('node:http');
const { ObjectStore } = require('./store');
const { S3Error, invalidArgument } = require('./errors');
const { parseRange } = require('./util');

/**
 * S3-ish REST API over plain Node http. No framework, no dependencies.
 *
 *   GET    /                          list buckets
 *   PUT    /:bucket                   create bucket
 *   DELETE /:bucket                   delete bucket
 *   PUT    /:bucket?versioning        enable/suspend versioning (JSON body)
 *   GET    /:bucket                   list objects (?prefix &delimiter &max-keys &marker)
 *   GET    /:bucket?versions          list object versions
 *   PUT    /:bucket/:key              put object
 *   GET    /:bucket/:key              get object (?versionId=, Range: supported)
 *   HEAD   /:bucket/:key              object metadata
 *   DELETE /:bucket/:key              delete object (?versionId=)
 *   POST   /:bucket/:key?uploads      initiate multipart upload
 *   PUT    /:bucket/:key?partNumber=N&uploadId=U   upload a part
 *   GET    /:bucket/:key?uploadId=U   list parts
 *   POST   /:bucket/:key?uploadId=U   complete multipart upload
 *   DELETE /:bucket/:key?uploadId=U   abort multipart upload
 *
 * Errors are JSON: `{ "error": { "code", "message" } }` with S3 error codes.
 * Auth (bearer token) and presigned-URL verification plug in via options.
 */

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, status, body, extraHeaders = {}) {
  const payload = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': payload.length, ...extraHeaders });
  res.end(payload);
}

function sendError(res, err) {
  if (err instanceof S3Error) {
    sendJson(res, err.status, err.toBody());
  } else {
    // eslint-disable-next-line no-console
    console.error(err);
    sendJson(res, 500, { error: { code: 'InternalError', message: 'Internal server error' } });
  }
}

/** Collect `x-amz-meta-*` headers into a plain object. */
function collectMetadata(headers) {
  const metadata = {};
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase().startsWith('x-amz-meta-')) {
      metadata[name.slice('x-amz-meta-'.length)] = value;
    }
  }
  return metadata;
}

function objectHeaders(entry) {
  const headers = {
    'Content-Type': entry.contentType,
    'Content-Length': entry.size,
    ETag: entry.etag,
    'Last-Modified': new Date(entry.lastModified).toUTCString(),
    'x-amz-version-id': entry.versionId,
  };
  for (const [k, v] of Object.entries(entry.metadata || {})) {
    headers[`x-amz-meta-${k}`] = v;
  }
  return headers;
}

function splitPath(pathname) {
  return pathname
    .split('/')
    .filter((seg) => seg !== '')
    .map((seg) => decodeURIComponent(seg));
}

function createServer(store, options = {}) {
  const authenticate = options.authenticate || null; // (req) => throws S3Error | null
  const verifyPresigned = options.verifyPresigned || null; // (req) => boolean

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const query = url.searchParams;
      const parts = splitPath(url.pathname);

      // Presigned GETs carry their own HMAC signature in the query string
      // and must not also need the bearer token.
      const isPresigned = query.has('X-Amz-Signature');
      if (!isPresigned && authenticate) authenticate(req);
      // The verifier throws AccessDenied / SignatureDoesNotMatch on failure.
      if (isPresigned && verifyPresigned) verifyPresigned(req, url);

      // --- Service level -------------------------------------------------
      if (parts.length === 0) {
        if (req.method !== 'GET') throw invalidArgument(`Unsupported method ${req.method} on /`);
        return sendJson(res, 200, { buckets: store.listBuckets() });
      }

      const [bucket, ...keyParts] = parts;
      const key = keyParts.join('/');

      // --- Bucket level --------------------------------------------------
      if (keyParts.length === 0) {
        if (req.method === 'PUT' && query.has('versioning')) {
          const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
          const status = body.status === 'Enabled' ? 'Enabled' : 'Suspended';
          await store.setVersioning(bucket, status);
          return sendJson(res, 200, { bucket, versioning: status });
        }
        if (req.method === 'PUT') {
          const created = await store.createBucket(bucket);
          return sendJson(res, 201, { bucket: created.name, created: created.created });
        }
        if (req.method === 'DELETE') {
          await store.deleteBucket(bucket);
          res.writeHead(204);
          return res.end();
        }
        if (req.method === 'GET' && query.has('versions')) {
          const result = store.listVersions(bucket, {
            prefix: query.get('prefix') || '',
            maxKeys: query.get('max-keys') || 1000,
            keyMarker: query.get('key-marker') || '',
            versionIdMarker: query.get('version-id-marker') || '',
          });
          return sendJson(res, 200, result);
        }
        if (req.method === 'GET') {
          const result = store.listObjects(bucket, {
            prefix: query.get('prefix') || '',
            delimiter: query.get('delimiter') || '',
            maxKeys: query.get('max-keys') || 1000,
            marker: query.get('marker') || '',
          });
          return sendJson(res, 200, result);
        }
        throw invalidArgument(`Unsupported method ${req.method} on /${bucket}`);
      }

      // --- Object level --------------------------------------------------
      const versionId = query.get('versionId') || undefined;
      const uploadId = query.get('uploadId') || undefined;

      if (req.method === 'PUT' && query.has('partNumber') && uploadId) {
        const partNumber = Number(query.get('partNumber'));
        const body = await readBody(req);
        const part = await store.uploadPart(bucket, key, uploadId, partNumber, body);
        return sendJson(res, 200, part, { ETag: part.etag });
      }
      if (req.method === 'POST' && query.has('uploads')) {
        const upload = await store.initiateMultipart(bucket, key, {
          contentType: req.headers['content-type'],
          metadata: collectMetadata(req.headers),
        });
        return sendJson(res, 200, upload);
      }
      if (req.method === 'POST' && uploadId) {
        const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        const result = await store.completeMultipart(bucket, key, uploadId, body.parts || []);
        return sendJson(res, 200, result, { ETag: result.etag });
      }
      if (req.method === 'GET' && uploadId) {
        const result = store.listParts(bucket, key, uploadId);
        return sendJson(res, 200, result);
      }
      if (req.method === 'DELETE' && uploadId) {
        await store.abortMultipart(bucket, key, uploadId);
        res.writeHead(204);
        return res.end();
      }
      if (req.method === 'PUT') {
        const body = await readBody(req);
        const entry = await store.putObject(bucket, key, body, {
          contentType: req.headers['content-type'],
          metadata: collectMetadata(req.headers),
        });
        return sendJson(res, 200, { etag: entry.etag, versionId: entry.versionId }, { ETag: entry.etag });
      }
      if (req.method === 'GET') {
        const { entry, buffer } = await store.getObject(bucket, key, { versionId });
        const range = parseRange(req.headers.range, buffer.length);
        if (req.headers.range && !range) {
          res.writeHead(416, { 'Content-Range': `bytes */${buffer.length}` });
          return res.end();
        }
        if (range) {
          const slice = buffer.subarray(range.start, range.end + 1);
          res.writeHead(206, {
            ...objectHeaders({ ...entry, size: slice.length }),
            'Content-Range': `bytes ${range.start}-${range.end}/${buffer.length}`,
            'Content-Length': slice.length,
          });
          return res.end(slice);
        }
        res.writeHead(200, objectHeaders(entry));
        return res.end(buffer);
      }
      if (req.method === 'HEAD') {
        const entry = store.headObject(bucket, key, { versionId });
        res.writeHead(200, objectHeaders(entry));
        return res.end();
      }
      if (req.method === 'DELETE') {
        const result = await store.deleteObject(bucket, key, { versionId });
        return sendJson(res, 200, result, { 'x-amz-version-id': result.versionId || '' });
      }
      throw invalidArgument(`Unsupported method ${req.method} on /${bucket}/${key}`);
    } catch (err) {
      if (err instanceof SyntaxError) {
        return sendError(res, invalidArgument('Request body is not valid JSON'));
      }
      return sendError(res, err);
    }
  });

  return server;
}

/** Start a server from a data directory. Used by the CLI and `node src/server.js`. */
async function serve({ dataDir = './data', port = 9000, host = '127.0.0.1', token, secret } = {}) {
  const store = new ObjectStore(dataDir);
  await store.load();
  const { createAuth } = require('./auth');
  const { createPresignVerifier } = require('./presign');
  const server = createServer(store, {
    authenticate: token ? createAuth(token) : null,
    // Always installed: with no OBJECTSTORE_SECRET it falls back to the
    // documented dev secret, so presigned URLs still work locally.
    verifyPresigned: createPresignVerifier(secret),
  });
  await new Promise((resolve) => server.listen(port, host, resolve));
  return { server, store, port: server.address().port };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const getArg = (name, fallback) => {
    const idx = args.indexOf(name);
    return idx !== -1 && args[idx + 1] ? args[idx + 1] : fallback;
  };
  const port = Number(getArg('--port', process.env.PORT || '9000'));
  const dataDir = getArg('--data', process.env.OBJECTSTORE_DATA || './data');
  serve({
    dataDir,
    port,
    token: process.env.OBJECTSTORE_TOKEN,
    secret: process.env.OBJECTSTORE_SECRET,
  })
    .then(({ port: actual }) => {
      // eslint-disable-next-line no-console
      console.log(`objectstore listening on http://127.0.0.1:${actual} (data: ${dataDir})`);
    })
    .catch((err) => {
      // eslint-disable-next-line no-console
      console.error(err);
      process.exit(1);
    });
}

module.exports = { createServer, serve, readBody, sendJson, sendError };
