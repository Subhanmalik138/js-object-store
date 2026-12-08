# ObjectStore — S3-lite Object Storage in zero-dependency Node.js

A small, honest S3-compatible object storage service written in plain Node.js
with **zero dependencies** — only Node built-ins (`node:http`, `node:crypto`,
`node:fs`, `node:test`). Buckets, versioning, multipart uploads, presigned
URLs, an HTTP API and a CLI client, all persisted on disk.

This is a learning-grade S3, not a production storage system: it stores object
bytes as files and metadata in a single JSON manifest, so it is easy to read
and reason about. It is not a drop-in replacement for S3 — see
[Differences from real S3](#differences-from-real-s3).

## Quick start

```bash
# Start the server (data in ./data, port 9000)
node src/server.js
# or, once installed globally / linked:
objectstore serve --port 9000 --data ./data

# In another terminal:
objectstore mb photos
echo "hello" > hello.txt
objectstore cp hello.txt objectstore://photos/hello.txt
objectstore ls photos
objectstore cp objectstore://photos/hello.txt ./downloaded.txt
objectstore presign photos/hello.txt --expires 300
objectstore rm photos/hello.txt
objectstore rb photos
```

## Features

- **Buckets** — create / list / delete, with S3-style name validation.
- **Objects** — PUT / GET / HEAD / DELETE, `Content-Type`, custom
  `x-amz-meta-*` metadata, MD5 ETags, and `Range: bytes=` requests
  (206 Partial Content, 416 when unsatisfiable).
- **Listing** — `prefix` filtering and `delimiter` grouping, so `GET /bucket`
  lists like a directory (`CommonPrefixes`, `Contents`, `IsTruncated`,
  `NextMarker` pagination).
- **Versioning** — enable per bucket with `PUT /bucket?versioning`
  (`{"status": "Enabled"}`). GET returns the latest version by default or a
  specific `?versionId=`. Deletes without a version id add a delete marker;
  old versions stay retrievable, and deleting the marker resurrects the
  object. `GET /bucket?versions` lists all versions, newest first.
- **Multipart uploads** — initiate, upload parts (5 MiB minimum except the
  last part, S3 rule), list parts, complete (assembles the object and returns
  the S3 multipart ETag `md5-of-md5s-N`), abort. Parts are validated by ETag
  at completion.
- **Presigned URLs** — HMAC-SHA256 signed GET URLs with an expiry
  (`X-Amz-Algorithm`, `X-Amz-Date`, `X-Amz-Expires`, `X-Amz-Signature`),
  verified by the server. The canonical string is
  `METHOD\n/path\n<expiry epoch>` — documented here so clients can reproduce
  it. This is not AWS SigV4.
- **Persistence** — objects live as files under the data directory, metadata
  in `manifest.json`. The manifest is rewritten atomically (write temp file,
  fsync, rename) and a backup copy is kept, so a crash never leaves a torn
  manifest; on startup the store reloads state, prunes orphaned files, and
  resumes in-flight multipart uploads.
- **Auth** — a single static bearer token for the admin API, from
  `OBJECTSTORE_TOKEN`. When set, every request except a valid presigned GET
  must carry `Authorization: Bearer <token>`. When unset the server is open
  (local-dev default).
- **CLI** — `serve`, `mb`, `rb`, `ls`, `cp`, `rm`, `presign` over the HTTP API.

## Design decisions

1. **Files on disk, metadata in one manifest.** Object bytes are plain files
   (`objects/<bucket>/<key>/<versionId>.bin`); all metadata is a single
   JSON manifest. That makes the on-disk state inspectable with `ls` and
   `cat`, and a crash can only ever lose the newest unflushed write, never
   corrupt earlier state.
2. **Atomic manifest writes instead of a database.** Every mutation rewrites
   the manifest via temp-file + fsync + rename, and keeps the previous copy
   as `manifest.json.bak`. It is slower than a real database for large
   buckets, but it is crash-safe with zero dependencies and the failure modes
   are easy to explain. (See `tests/persistence.test.js` for the recovery
   cases this covers.)
3. **Versioning as a per-key version list.** Each key maps to a list of
   versions, newest last; a delete marker is just a version with
   `deleted: true` and no data file. That one representation covers latest
   reads, `versionId` reads, listing, and delete-marker resurrection without
   special cases.
4. **Errors carry S3 codes.** Responses are JSON
   (`{ "error": { "code", "message" } }`) with S3 error codes
   (`NoSuchBucket`, `NoSuchKey`, `BucketAlreadyExists`, `EntityTooSmall`,
   `SignatureDoesNotMatch`, …) and the matching HTTP status, so clients
   written against S3 error handling mostly work unchanged.

## HTTP API

Base URL defaults to `http://127.0.0.1:9000`.

| Method | Path | Description |
| ------ | ---- | ----------- |
| GET | `/` | List buckets |
| PUT | `/:bucket` | Create bucket |
| DELETE | `/:bucket` | Delete empty bucket |
| PUT | `/:bucket?versioning` | Enable/suspend versioning (`{"status": "Enabled"}`) |
| GET | `/:bucket` | List objects (`?prefix=&delimiter=&max-keys=&marker=`) |
| GET | `/:bucket?versions` | List object versions |
| PUT | `/:bucket/:key` | Put object (headers: `Content-Type`, `x-amz-meta-*`) |
| GET | `/:bucket/:key` | Get object (`?versionId=`, `Range:` supported) |
| HEAD | `/:bucket/:key` | Object metadata |
| DELETE | `/:bucket/:key` | Delete object (`?versionId=` deletes one version) |
| POST | `/:bucket/:key?uploads` | Initiate multipart upload |
| PUT | `/:bucket/:key?partNumber=N&uploadId=U` | Upload a part |
| GET | `/:bucket/:key?uploadId=U` | List parts |
| POST | `/:bucket/:key?uploadId=U` | Complete upload (`{"parts": [{"partNumber": 1, "etag": "..."}]}`) |
| DELETE | `/:bucket/:key?uploadId=U` | Abort upload |

## CLI

```
objectstore serve [--port 9000] [--data ./data]
objectstore mb <bucket>
objectstore rb <bucket>
objectstore ls [bucket[/prefix]]
objectstore cp <src> <dst>            # one side is objectstore://bucket/key
objectstore rm <bucket/key> [--version-id <id>]
objectstore presign <bucket/key> [--expires <seconds>]
```

Environment: `OBJECTSTORE_ENDPOINT` (default `http://127.0.0.1:9000`),
`OBJECTSTORE_TOKEN`, `OBJECTSTORE_SECRET`, `OBJECTSTORE_DATA`.

## Configuration

| Variable | Default | Purpose |
| -------- | ------- | ------- |
| `PORT` / `--port` | `9000` | Listen port |
| `OBJECTSTORE_DATA` / `--data` | `./data` | Data directory |
| `OBJECTSTORE_TOKEN` | *(unset = open)* | Bearer token required by the API |
| `OBJECTSTORE_SECRET` | `objectstore-dev-secret-change-me` | HMAC secret for presigned URLs |

Set `OBJECTSTORE_TOKEN` and `OBJECTSTORE_SECRET` to real values before
exposing the server beyond localhost. Never commit real secrets — the
defaults are placeholders for local development only.

## Running the tests

```bash
npm test        # node:test, no dependencies to install
```

53 tests, covering the storage engine (buckets, objects, listing, versioning,
multipart, persistence recovery), presigned URLs and auth, the CLI as a
subprocess, and live HTTP round trips against a real server on localhost.

## Project structure

```
src/
  store.js      storage engine: buckets, objects, versions, multipart, persistence
  server.js     HTTP server (S3-ish REST API)
  presign.js    HMAC-SHA256 presigned URL signing + verification
  auth.js       static bearer-token guard
  cli.js        CLI client over the HTTP API
  util.js       md5/ETag helpers, atomic writes, range parsing
  errors.js     S3-style errors (code + HTTP status)
  index.js      library entry point
bin/objectstore CLI entry point
tests/          node:test suites (store, versioning, multipart, presign, cli,
                persistence, server)
```

## Differences from real S3

- Signing is a simplified HMAC scheme, not AWS SigV4.
- No IAM, policies, ACLs, or per-object permissions beyond the bearer token.
- No lifecycle rules, replication, encryption at rest, or checksums beyond MD5.
- The manifest is a single JSON file: fine for thousands of objects, not for
  millions. Multipart assembly buffers parts in memory.
- Error bodies are JSON, not S3 XML.

## License

MIT — see [LICENSE](LICENSE).
