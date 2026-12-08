'use strict';

/**
 * Error type carrying an S3-style error code plus an HTTP status.
 * Serialised to the client as JSON: `{ "error": { "code", "message" } }`.
 */
class S3Error extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'S3Error';
    this.status = status;
    this.code = code;
  }

  toBody() {
    return { error: { code: this.code, message: this.message } };
  }
}

function noSuchBucket(bucket) {
  return new S3Error(404, 'NoSuchBucket', `The specified bucket does not exist: ${bucket}`);
}

function noSuchKey(key) {
  return new S3Error(404, 'NoSuchKey', `The specified key does not exist: ${key}`);
}

function bucketAlreadyExists(bucket) {
  return new S3Error(409, 'BucketAlreadyExists', `The requested bucket name is not available: ${bucket}`);
}

function bucketNotEmpty(bucket) {
  return new S3Error(409, 'BucketNotEmpty', `The bucket you tried to delete is not empty: ${bucket}`);
}

function invalidArgument(message) {
  return new S3Error(400, 'InvalidArgument', message);
}

function invalidBucketName(bucket) {
  return new S3Error(
    400,
    'InvalidBucketName',
    `The specified bucket is not valid: ${bucket}. ` +
      'Names must be 3-63 characters, lowercase letters, numbers, dots and hyphens, ' +
      'and start and end with a letter or number.',
  );
}

function noSuchUpload(uploadId) {
  return new S3Error(404, 'NoSuchUpload', `The specified multipart upload does not exist: ${uploadId}`);
}

function invalidPart(message) {
  return new S3Error(400, 'InvalidPart', message);
}

function entityTooSmall(message) {
  return new S3Error(400, 'EntityTooSmall', message);
}

function accessDenied(message) {
  return new S3Error(403, 'AccessDenied', message || 'Access denied');
}

function signatureDoesNotMatch(message) {
  return new S3Error(403, 'SignatureDoesNotMatch', message || 'The request signature we calculated does not match the signature you provided.');
}

module.exports = {
  S3Error,
  noSuchBucket,
  noSuchKey,
  bucketAlreadyExists,
  bucketNotEmpty,
  invalidArgument,
  invalidBucketName,
  noSuchUpload,
  invalidPart,
  entityTooSmall,
  accessDenied,
  signatureDoesNotMatch,
};
