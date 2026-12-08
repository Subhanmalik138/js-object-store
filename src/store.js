'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  md5Hex,
  etag,
  randomId,
  nowIso,
  atomicWriteFile,
  encodeKeySegments,
} = require('./util');
const {
  noSuchBucket,
  noSuchKey,
  bucketAlreadyExists,
  bucketNotEmpty,
  invalidBucketName,
  invalidArgument,
} = require('./errors');

// S3 bucket naming: 3-63 chars, lowercase, digits, dots, hyphens;
// must start and end with a letter or digit.
const BUCKET_NAME_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;

/** Minimum part size for multipart uploads (S3 rule): 5 MiB, except the last part. */
const MIN_PART_SIZE = 5 * 1024 * 1024;

/**
 * On-disk layout under the data directory:
 *
 *   manifest.json                 — buckets, object metadata, uploads (atomic writes)
 *   objects/<bucket>/<key...>/<versionId>.bin
 *   uploads/<uploadId>/part-<n>.bin
 *
 * Object bytes live in plain files; all metadata lives in the manifest,
 * which is rewritten atomically (write temp + fsync + rename) on every
 * mutation, so a crash never leaves a torn manifest behind.
 *
 * Each object key maps to a list of versions, newest last. A version with
 * `deleted: true` is a delete marker (no data file). When versioning is
 * suspended a PUT replaces the whole list with a single fresh version.
 */
class ObjectStore {
  constructor(dataDir) {
    this.dataDir = path.resolve(dataDir);
    this.manifestPath = path.join(this.dataDir, 'manifest.json');
    this.objectsDir = path.join(this.dataDir, 'objects');
    this.uploadsDir = path.join(this.dataDir, 'uploads');
    this.manifest = { buckets: {}, objects: {} };
  }

  /** Load the manifest from disk (or start empty) and recover state. */
  async load() {
    await fs.promises.mkdir(this.dataDir, { recursive: true });
    await fs.promises.mkdir(this.objectsDir, { recursive: true });
    await fs.promises.mkdir(this.uploadsDir, { recursive: true });
    try {
      const raw = await fs.promises.readFile(this.manifestPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed.buckets && parsed.objects) {
        this.manifest = parsed;
      }
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      // No manifest yet — fresh store.
    }
    // Recovery: drop manifest entries whose data file is gone (a crash
    // between writing the object file and the manifest leaves the reverse
    // case, which the atomic rename already prevents).
    for (const [mapKey, entry] of Object.entries(this.manifest.objects)) {
      entry.versions = entry.versions.filter((v) => v.deleted || this._dataFileExists(v));
      if (entry.versions.length === 0) delete this.manifest.objects[mapKey];
    }
    // Recovery: drop multipart uploads whose part files are missing.
    for (const upload of Object.values(this.manifest.uploads || {})) {
      for (const [num, part] of Object.entries(upload.parts || {})) {
        if (!fs.existsSync(part.dataFile)) delete upload.parts[num];
      }
    }
    return this;
  }

  _dataFileExists(version) {
    if (!version.dataFile) return false;
    try {
      fs.accessSync(path.join(this.dataDir, version.dataFile));
      return true;
    } catch {
      return false;
    }
  }

  async _save() {
    await atomicWriteFile(this.manifestPath, JSON.stringify(this.manifest, null, 2));
  }

  _mapKey(bucket, key) {
    return `${bucket}\n${key}`;
  }

  _dataFilePath(bucket, key, versionId) {
    const segments = [bucket, ...encodeKeySegments(key), `${versionId}.bin`];
    return path.join(this.objectsDir, ...segments);
  }

  _relativeDataPath(bucket, key, versionId) {
    const segments = [bucket, ...encodeKeySegments(key), `${versionId}.bin`];
    return path.join('objects', ...segments);
  }

  _requireBucket(bucket) {
    const b = this.manifest.buckets[bucket];
    if (!b) throw noSuchBucket(bucket);
    return b;
  }

  _validateBucketName(bucket) {
    if (typeof bucket !== 'string' || !BUCKET_NAME_RE.test(bucket) || bucket.includes('..')) {
      throw invalidBucketName(bucket);
    }
  }

  // ---- Buckets ----------------------------------------------------------

  async createBucket(bucket) {
    this._validateBucketName(bucket);
    if (this.manifest.buckets[bucket]) throw bucketAlreadyExists(bucket);
    this.manifest.buckets[bucket] = {
      name: bucket,
      created: nowIso(),
      versioning: 'Suspended',
    };
    await this._save();
    return this.manifest.buckets[bucket];
  }

  async deleteBucket(bucket) {
    this._requireBucket(bucket);
    const hasObjects = Object.keys(this.manifest.objects).some((k) => k.startsWith(`${bucket}\n`));
    if (hasObjects) throw bucketNotEmpty(bucket);
    delete this.manifest.buckets[bucket];
    await this._save();
  }

  listBuckets() {
    return Object.values(this.manifest.buckets)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((b) => ({ name: b.name, created: b.created }));
  }

  getBucketVersioning(bucket) {
    const b = this._requireBucket(bucket);
    return b.versioning || 'Suspended';
  }

  async setVersioning(bucket, status) {
    const b = this._requireBucket(bucket);
    if (status !== 'Enabled' && status !== 'Suspended') {
      throw invalidArgument('Versioning status must be "Enabled" or "Suspended"');
    }
    b.versioning = status;
    await this._save();
    return status;
  }

  /**
   * List every version of every object in a bucket, newest first within
   * each key (S3 `?versions` semantics). Delete markers are included and
   * flagged with `isDeleteMarker: true`.
   */
  listVersions(bucket, { prefix = '', maxKeys = 1000, keyMarker = '', versionIdMarker = '' } = {}) {
    this._requireBucket(bucket);
    maxKeys = Math.max(1, Math.min(1000, Number(maxKeys) || 1000));
    const versions = [];
    const keys = Object.keys(this.manifest.objects)
      .filter((k) => k.startsWith(`${bucket}\n`))
      .map((k) => k.slice(bucket.length + 1))
      .filter((k) => k.startsWith(prefix))
      .sort();
    for (const key of keys) {
      const record = this.manifest.objects[this._mapKey(bucket, key)];
      const ordered = [...record.versions].reverse(); // newest first
      for (const v of ordered) {
        if (keyMarker && (key < keyMarker || (key === keyMarker && v.versionId <= versionIdMarker))) continue;
        versions.push({
          key,
          versionId: v.versionId,
          isLatest: v === record.versions[record.versions.length - 1],
          isDeleteMarker: !!v.deleted,
          lastModified: v.lastModified,
          etag: v.etag,
          size: v.size,
          contentType: v.contentType,
        });
        if (versions.length >= maxKeys) break;
      }
      if (versions.length >= maxKeys) break;
    }
    const isTruncated = versions.length >= maxKeys;
    return {
      versions,
      isTruncated,
      nextKeyMarker: isTruncated ? versions[versions.length - 1].key : null,
      nextVersionIdMarker: isTruncated ? versions[versions.length - 1].versionId : null,
    };
  }

  // ---- Objects ----------------------------------------------------------

  /**
   * Store an object. Returns the version entry.
   * With versioning enabled the new version is appended and old versions
   * are kept; with versioning suspended the object is replaced by a
   * single fresh version.
   */
  async putObject(bucket, key, buffer, { contentType, metadata } = {}) {
    const bucketRecord = this._requireBucket(bucket);
    if (!key) throw invalidArgument('Object key must not be empty');
    const versionId = randomId('v');
    const dataFile = this._relativeDataPath(bucket, key, versionId);
    const absPath = path.join(this.dataDir, dataFile);
    await fs.promises.mkdir(path.dirname(absPath), { recursive: true });
    await fs.promises.writeFile(absPath, buffer);
    const entry = {
      versionId,
      size: buffer.length,
      etag: etag(buffer),
      contentType: contentType || 'application/octet-stream',
      metadata: metadata || {},
      lastModified: nowIso(),
      deleted: false,
      dataFile,
    };
    const mapKey = this._mapKey(bucket, key);
    const versioningEnabled = bucketRecord.versioning === 'Enabled';
    if (versioningEnabled && this.manifest.objects[mapKey]) {
      this.manifest.objects[mapKey].versions.push(entry);
    } else {
      // Replacing: remove the previous version's data file(s) first.
      const old = this.manifest.objects[mapKey];
      if (old) for (const v of old.versions) await this._removeDataFile(v);
      this.manifest.objects[mapKey] = { versions: [entry] };
    }
    await this._save();
    return entry;
  }

  _latestVersion(bucket, key, versionId) {
    const record = this.manifest.objects[this._mapKey(bucket, key)];
    if (!record || record.versions.length === 0) throw noSuchKey(key);
    if (versionId) {
      const found = record.versions.find((v) => v.versionId === versionId);
      if (!found) throw noSuchKey(key);
      return found;
    }
    return record.versions[record.versions.length - 1];
  }

  /** Read an object version's bytes plus its metadata entry. */
  async getObject(bucket, key, { versionId } = {}) {
    this._requireBucket(bucket);
    const entry = this._latestVersion(bucket, key, versionId);
    if (entry.deleted) throw noSuchKey(key);
    const buffer = await fs.promises.readFile(path.join(this.dataDir, entry.dataFile));
    return { entry, buffer };
  }

  /** Metadata-only lookup (HEAD). Returns the entry or throws. */
  headObject(bucket, key, { versionId } = {}) {
    this._requireBucket(bucket);
    const entry = this._latestVersion(bucket, key, versionId);
    if (entry.deleted) throw noSuchKey(key);
    return entry;
  }

  /**
   * Delete an object.
   * - With a versionId: permanently removes that one version.
   * - Without one, versioning enabled: appends a delete marker — the
   *   object reads as deleted, but earlier versions stay retrievable.
   * - Without one, versioning suspended: removes the object entirely.
   * Returns `{ versionId, deleteMarker }`.
   */
  async deleteObject(bucket, key, { versionId } = {}) {
    const bucketRecord = this._requireBucket(bucket);
    const mapKey = this._mapKey(bucket, key);
    const record = this.manifest.objects[mapKey];
    if (!record || record.versions.length === 0) throw noSuchKey(key);
    if (versionId) {
      const idx = record.versions.findIndex((v) => v.versionId === versionId);
      if (idx === -1) throw noSuchKey(key);
      const [removed] = record.versions.splice(idx, 1);
      await this._removeDataFile(removed);
      if (record.versions.length === 0) delete this.manifest.objects[mapKey];
      await this._save();
      return { versionId, deleteMarker: false };
    }
    if (bucketRecord.versioning === 'Enabled') {
      const marker = {
        versionId: randomId('v'),
        size: 0,
        etag: null,
        contentType: null,
        metadata: {},
        lastModified: nowIso(),
        deleted: true,
        dataFile: null,
      };
      record.versions.push(marker);
      await this._save();
      return { versionId: marker.versionId, deleteMarker: true };
    }
    const lastVersionId = record.versions[record.versions.length - 1].versionId;
    for (const v of record.versions) await this._removeDataFile(v);
    delete this.manifest.objects[mapKey];
    await this._save();
    return { versionId: lastVersionId, deleteMarker: false };
  }

  async _removeDataFile(version) {
    if (!version.dataFile) return;
    try {
      await fs.promises.unlink(path.join(this.dataDir, version.dataFile));
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }

  /**
   * List objects in a bucket, S3 style: `prefix` filters keys, `delimiter`
   * (usually `/`) rolls keys past the first delimiter occurrence into
   * `commonPrefixes`, `marker` paginates, `maxKeys` caps the page.
   */
  listObjects(bucket, { prefix = '', delimiter = '', maxKeys = 1000, marker = '' } = {}) {
    this._requireBucket(bucket);
    maxKeys = Math.max(1, Math.min(1000, Number(maxKeys) || 1000));
    const keys = Object.keys(this.manifest.objects)
      .filter((k) => k.startsWith(`${bucket}\n`))
      .map((k) => k.slice(bucket.length + 1))
      .filter((k) => k.startsWith(prefix))
      .sort();
    const contents = [];
    const prefixes = new Set();
    for (const key of keys) {
      if (marker && key <= marker) continue;
      const record = this.manifest.objects[this._mapKey(bucket, key)];
      const latest = record.versions[record.versions.length - 1];
      if (latest.deleted) continue; // hidden behind a delete marker
      const rest = key.slice(prefix.length);
      if (delimiter) {
        const idx = rest.indexOf(delimiter);
        if (idx !== -1) {
          prefixes.add(prefix + rest.slice(0, idx + delimiter.length));
          continue;
        }
      }
      contents.push({
        key,
        lastModified: latest.lastModified,
        etag: latest.etag,
        size: latest.size,
        contentType: latest.contentType,
      });
      if (contents.length >= maxKeys) break;
    }
    const isTruncated = contents.length >= maxKeys && keys.some((k) => k > contents[contents.length - 1].key);
    return {
      contents,
      commonPrefixes: [...prefixes].sort(),
      isTruncated,
      nextMarker: isTruncated ? contents[contents.length - 1].key : null,
    };
  }
}

module.exports = { ObjectStore, MIN_PART_SIZE };
