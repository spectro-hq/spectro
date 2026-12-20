import { createHash, createHmac, randomBytes } from 'node:crypto';
import {
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { sha256Hex } from './gzip.js';
import { ArtifactValidationError, SHA256_HEX_PATTERN } from './limits.js';

export class BlobNotFoundError extends Error {
  constructor(message = 'Artifact blob was not found.') {
    super(message);
    this.name = 'BlobNotFoundError';
  }
}

export class BlobChecksumMismatchError extends Error {
  constructor(message = 'Artifact blob checksum verification failed.') {
    super(message);
    this.name = 'BlobChecksumMismatchError';
  }
}

export class BlobStorageError extends Error {
  constructor(message = 'Artifact blob storage operation failed.') {
    super(message);
    this.name = 'BlobStorageError';
  }
}

export interface StoredBlobInfo {
  readonly key: string;
  readonly sha256Checksum: string;
  readonly byteLength: number;
}

export interface CleanupStagingOptions {
  readonly olderThanMs: number;
  readonly maxDelete: number;
  readonly now?: () => number;
}

export interface ArtifactBlobStore {
  putStaging(key: string, data: Uint8Array, expectedSha256?: string): Promise<StoredBlobInfo>;
  readStaging(key: string, expectedSha256?: string): Promise<Buffer>;
  promoteToImmutable(
    stagingKey: string,
    immutableKey: string,
    expectedSha256: string,
  ): Promise<StoredBlobInfo>;
  readImmutable(key: string, expectedSha256: string): Promise<Buffer>;
  deleteStaging(key: string): Promise<void>;
  cleanupAbandonedStaging(options: CleanupStagingOptions): Promise<number>;
}

const BLOB_KEY_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/;

export function assertValidBlobKey(key: string): string {
  if (
    key.length === 0 ||
    key.length > 512 ||
    key.startsWith('/') ||
    key.endsWith('/') ||
    key.includes('\\') ||
    key.includes('\0') ||
    key.includes('//')
  ) {
    throw new ArtifactValidationError('invalid_blob_key', 'Artifact blob key is invalid.');
  }
  const segments = key.split('/');
  for (const segment of segments) {
    if (segment === '.' || segment === '..' || !BLOB_KEY_SEGMENT_PATTERN.test(segment)) {
      throw new ArtifactValidationError('invalid_blob_key', 'Artifact blob key is invalid.');
    }
  }
  return key;
}

function assertSha256Format(checksum: string): string {
  if (!SHA256_HEX_PATTERN.test(checksum)) {
    throw new ArtifactValidationError('invalid_checksum', 'SHA-256 checksum is invalid.');
  }
  return checksum;
}

function verifyChecksum(data: Uint8Array, expectedSha256: string): string {
  const actual = sha256Hex(data);
  if (actual !== expectedSha256) {
    throw new BlobChecksumMismatchError();
  }
  return actual;
}

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === code
  );
}

export class LocalArtifactBlobStore implements ArtifactBlobStore {
  readonly #rootDir: string;
  readonly #maxReadBytes: number;
  #resolvedRoot: string | undefined;

  constructor(options: { readonly rootDir: string; readonly maxReadBytes?: number }) {
    if (!options.rootDir || options.rootDir.trim() === '') {
      throw new Error('LocalArtifactBlobStore requires a non-empty rootDir.');
    }
    this.#rootDir = resolve(options.rootDir);
    this.#maxReadBytes = options.maxReadBytes ?? 16 * 1024 * 1024;
  }

  async #ensureRoot(): Promise<string> {
    if (this.#resolvedRoot !== undefined) return this.#resolvedRoot;
    await mkdir(this.#rootDir, { recursive: true, mode: 0o700 });
    this.#resolvedRoot = await realpath(this.#rootDir);
    return this.#resolvedRoot;
  }

  async #resolveInsideRoot(key: string, checkExistingRealpath = true): Promise<string> {
    assertValidBlobKey(key);
    const root = await this.#ensureRoot();
    const target = resolve(root, ...key.split('/'));
    const rel = relative(root, target);
    if (rel === '' || rel.startsWith('..') || rel.includes(`..${sep}`) || isAbsolute(rel)) {
      throw new ArtifactValidationError('invalid_blob_key', 'Blob key escapes storage root.');
    }
    if (checkExistingRealpath) {
      let current = dirname(target);
      while (current !== root && current.startsWith(`${root}${sep}`)) {
        try {
          // oxlint-disable-next-line no-await-in-loop -- walk parent directories up to root for symlink jail check.
          const real = await realpath(current);
          const parentRel = relative(root, real);
          if (parentRel.startsWith('..') || isAbsolute(parentRel)) {
            throw new ArtifactValidationError(
              'invalid_blob_key',
              'Blob parent path escapes storage root.',
            );
          }
          break;
        } catch (error) {
          if (isErrno(error, 'ENOENT')) {
            current = dirname(current);
            continue;
          }
          throw error;
        }
      }
    }
    return target;
  }

  async #atomicWrite(target: string, data: Uint8Array): Promise<void> {
    const dir = dirname(target);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const root = await this.#ensureRoot();
    const realDir = await realpath(dir);
    const dirRel = relative(root, realDir);
    if (dirRel.startsWith('..') || isAbsolute(dirRel)) {
      throw new ArtifactValidationError('invalid_blob_key', 'Blob directory escapes storage root.');
    }
    const tempPath = join(realDir, `.tmp-${process.pid}-${randomBytes(8).toString('hex')}`);
    try {
      await writeFile(tempPath, data, { flag: 'wx', mode: 0o600 });
      await rename(tempPath, target);
    } catch (error) {
      await unlink(tempPath).catch(() => undefined);
      throw error;
    }
  }

  async #readVerified(target: string, expectedSha256?: string): Promise<Buffer> {
    const root = await this.#ensureRoot();
    let realTarget: string;
    try {
      realTarget = await realpath(target);
    } catch (error) {
      if (isErrno(error, 'ENOENT')) throw new BlobNotFoundError();
      throw new BlobStorageError('Failed to resolve artifact blob path.');
    }
    const rel = relative(root, realTarget);
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
      throw new ArtifactValidationError('invalid_blob_key', 'Blob path escapes storage root.');
    }
    let info;
    try {
      info = await stat(realTarget);
    } catch (error) {
      if (isErrno(error, 'ENOENT')) throw new BlobNotFoundError();
      throw new BlobStorageError('Failed to stat artifact blob.');
    }
    if (!info.isFile()) {
      throw new BlobStorageError('Artifact blob path is not a regular file.');
    }
    if (info.size > this.#maxReadBytes) {
      throw new BlobStorageError('Artifact blob exceeds maximum readable size.');
    }
    const data = await readFile(realTarget);
    if (expectedSha256 !== undefined) {
      verifyChecksum(data, assertSha256Format(expectedSha256));
    }
    return data;
  }

  async putStaging(
    key: string,
    data: Uint8Array,
    expectedSha256?: string,
  ): Promise<StoredBlobInfo> {
    const actualChecksum = sha256Hex(data);
    if (expectedSha256 !== undefined) {
      if (actualChecksum !== assertSha256Format(expectedSha256)) {
        throw new BlobChecksumMismatchError();
      }
    }
    const target = await this.#resolveInsideRoot(key);
    try {
      await this.#atomicWrite(target, data);
    } catch (error) {
      if (error instanceof ArtifactValidationError) throw error;
      throw new BlobStorageError('Failed to write staged artifact blob.');
    }
    return { key, sha256Checksum: actualChecksum, byteLength: data.byteLength };
  }

  async readStaging(key: string, expectedSha256?: string): Promise<Buffer> {
    const target = await this.#resolveInsideRoot(key);
    try {
      return await this.#readVerified(target, expectedSha256);
    } catch (error) {
      if (
        error instanceof BlobNotFoundError ||
        error instanceof BlobChecksumMismatchError ||
        error instanceof ArtifactValidationError ||
        error instanceof BlobStorageError
      ) {
        throw error;
      }
      throw new BlobStorageError('Failed to read staged artifact blob.');
    }
  }

  async promoteToImmutable(
    stagingKey: string,
    immutableKey: string,
    expectedSha256: string,
  ): Promise<StoredBlobInfo> {
    const expected = assertSha256Format(expectedSha256);
    const immutableTarget = await this.#resolveInsideRoot(immutableKey);

    try {
      const existing = await this.#readVerified(immutableTarget);
      verifyChecksum(existing, expected);
      return { key: immutableKey, sha256Checksum: expected, byteLength: existing.byteLength };
    } catch (error) {
      if (error instanceof BlobChecksumMismatchError) throw error;
      if (!(error instanceof BlobNotFoundError)) throw error;
    }

    const stagingTarget = await this.#resolveInsideRoot(stagingKey);
    const stagedData = await this.#readVerified(stagingTarget, expected);
    try {
      await this.#atomicWrite(immutableTarget, stagedData);
    } catch (error) {
      if (error instanceof ArtifactValidationError) throw error;
      throw new BlobStorageError('Failed to promote artifact blob.');
    }
    return { key: immutableKey, sha256Checksum: expected, byteLength: stagedData.byteLength };
  }

  async readImmutable(key: string, expectedSha256: string): Promise<Buffer> {
    const target = await this.#resolveInsideRoot(key);
    try {
      return await this.#readVerified(target, expectedSha256);
    } catch (error) {
      if (
        error instanceof BlobNotFoundError ||
        error instanceof BlobChecksumMismatchError ||
        error instanceof ArtifactValidationError ||
        error instanceof BlobStorageError
      ) {
        throw error;
      }
      throw new BlobStorageError('Failed to read immutable artifact blob.');
    }
  }

  async deleteStaging(key: string): Promise<void> {
    const target = await this.#resolveInsideRoot(key);
    await rm(target, { force: true });
  }

  async cleanupAbandonedStaging(options: CleanupStagingOptions): Promise<number> {
    if (!Number.isFinite(options.olderThanMs) || options.olderThanMs <= 0) {
      throw new ArtifactValidationError('invalid_limit', 'Cleanup age threshold must be positive.');
    }
    if (!Number.isInteger(options.maxDelete) || options.maxDelete < 1) {
      throw new ArtifactValidationError('invalid_limit', 'Cleanup maxDelete must be positive.');
    }
    const root = await this.#ensureRoot();
    const stagingDir = join(root, 'staging');
    let entries;
    try {
      entries = await readdir(stagingDir, { withFileTypes: true });
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return 0;
      throw new BlobStorageError('Failed to scan staging directory.');
    }
    const cutoff = (options.now ?? Date.now)() - options.olderThanMs;
    let deleted = 0;
    for (const entry of entries) {
      if (deleted >= options.maxDelete) break;
      if (!entry.isFile()) continue;
      const filePath = join(stagingDir, entry.name);
      // oxlint-disable-next-line no-await-in-loop -- bounded sequential cleanup avoids fd spikes.
      const fileStat = await stat(filePath).catch(() => undefined);
      if (fileStat === undefined || fileStat.mtimeMs >= cutoff) continue;
      // oxlint-disable-next-line no-await-in-loop -- bounded sequential cleanup avoids fd spikes.
      await unlink(filePath).catch(() => undefined);
      deleted += 1;
    }
    return deleted;
  }
}

export interface S3ArtifactBlobStoreOptions {
  readonly endpoint: string;
  readonly bucket: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
  readonly forcePathStyle?: boolean;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

function sha256HexBytes(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function rfc3986Encode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/gu,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function formatAmzDate(date: Date): { readonly amzDate: string; readonly dateStamp: string } {
  const iso = date.toISOString().replaceAll('-', '').replaceAll(':', '');
  const amzDate = `${iso.slice(0, 15)}Z`;
  return { amzDate, dateStamp: amzDate.slice(0, 8) };
}

/**
 * Lightweight S3-compatible HTTP object store adapter using Node's built-in
 * crypto AWS SigV4 signing and fetch with bounded request timeouts.
 */
export class S3ArtifactBlobStore implements ArtifactBlobStore {
  readonly #endpoint: URL;
  readonly #bucket: string;
  readonly #region: string;
  readonly #accessKeyId: string;
  readonly #secretAccessKey: string;
  readonly #sessionToken: string | undefined;
  readonly #forcePathStyle: boolean;
  readonly #timeoutMs: number;
  readonly #fetchImpl: typeof fetch;

  constructor(options: S3ArtifactBlobStoreOptions) {
    this.#endpoint = new URL(options.endpoint);
    if (this.#endpoint.protocol !== 'https:' && this.#endpoint.protocol !== 'http:') {
      throw new Error('S3ArtifactBlobStore endpoint must use HTTP or HTTPS.');
    }
    this.#bucket = options.bucket;
    this.#region = options.region;
    this.#accessKeyId = options.accessKeyId;
    this.#secretAccessKey = options.secretAccessKey;
    this.#sessionToken = options.sessionToken;
    this.#forcePathStyle = options.forcePathStyle ?? true;
    this.#timeoutMs = options.timeoutMs ?? 15_000;
    this.#fetchImpl = options.fetchImpl ?? fetch;
  }

  #buildObjectUrl(key: string): { readonly url: URL; readonly canonicalUri: string } {
    assertValidBlobKey(key);
    const encodedKey = key.split('/').map(rfc3986Encode).join('/');
    const base = new URL(this.#endpoint.toString());
    if (this.#forcePathStyle) {
      const basePath = base.pathname.replace(/\/+$/u, '');
      const path = `${basePath}/${rfc3986Encode(this.#bucket)}/${encodedKey}`;
      base.pathname = path;
      return { url: base, canonicalUri: path };
    }
    base.hostname = `${this.#bucket}.${base.hostname}`;
    const path = `/${encodedKey}`;
    base.pathname = path;
    return { url: base, canonicalUri: path };
  }

  async #signedRequest(
    method: 'GET' | 'HEAD' | 'PUT' | 'DELETE',
    key: string,
    body?: Uint8Array,
    extraHeaders: Record<string, string> = {},
  ): Promise<Response> {
    const { url, canonicalUri } = this.#buildObjectUrl(key);
    const { amzDate, dateStamp } = formatAmzDate(new Date());
    const payloadHash = body === undefined ? sha256HexBytes('') : sha256HexBytes(body);
    const headers: Record<string, string> = {
      host: url.host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      ...(this.#sessionToken === undefined ? {} : { 'x-amz-security-token': this.#sessionToken }),
      ...extraHeaders,
    };

    const sortedKeys = Object.keys(headers)
      .map((name) => name.toLowerCase())
      // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 target predates toSorted.
      .sort();
    const canonicalHeaders = sortedKeys
      .map((name) => `${name}:${(headers[name] ?? '').trim()}\n`)
      .join('');
    const signedHeaders = sortedKeys.join(';');
    const canonicalRequest = [
      method,
      canonicalUri,
      '',
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n');
    const credentialScope = `${dateStamp}/${this.#region}/s3/aws4_request`;
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      credentialScope,
      sha256HexBytes(canonicalRequest),
    ].join('\n');
    const kDate = hmacSha256(`AWS4${this.#secretAccessKey}`, dateStamp);
    const kRegion = hmacSha256(kDate, this.#region);
    const kService = hmacSha256(kRegion, 's3');
    const kSigning = hmacSha256(kService, 'aws4_request');
    const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

    const requestHeaders: Record<string, string> = {
      ...headers,
      authorization: `AWS4-HMAC-SHA256 Credential=${this.#accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    };
    delete requestHeaders.host;

    try {
      return await this.#fetchImpl(url.toString(), {
        method,
        headers: requestHeaders,
        ...(body === undefined ? {} : { body: Buffer.from(body) }),
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch {
      throw new BlobStorageError('S3 artifact storage request failed or timed out.');
    }
  }

  async putStaging(
    key: string,
    data: Uint8Array,
    expectedSha256?: string,
  ): Promise<StoredBlobInfo> {
    const actualChecksum = sha256Hex(data);
    if (expectedSha256 !== undefined && actualChecksum !== assertSha256Format(expectedSha256)) {
      throw new BlobChecksumMismatchError();
    }
    const response = await this.#signedRequest('PUT', key, data, {
      'content-type': 'application/octet-stream',
    });
    if (!response.ok) {
      throw new BlobStorageError(`S3 staging upload failed with status ${response.status}.`);
    }
    return { key, sha256Checksum: actualChecksum, byteLength: data.byteLength };
  }

  async readStaging(key: string, expectedSha256?: string): Promise<Buffer> {
    const response = await this.#signedRequest('GET', key);
    if (response.status === 404) throw new BlobNotFoundError();
    if (!response.ok) {
      throw new BlobStorageError(`S3 staging read failed with status ${response.status}.`);
    }
    const data = Buffer.from(await response.arrayBuffer());
    if (expectedSha256 !== undefined) verifyChecksum(data, assertSha256Format(expectedSha256));
    return data;
  }

  async promoteToImmutable(
    stagingKey: string,
    immutableKey: string,
    expectedSha256: string,
  ): Promise<StoredBlobInfo> {
    const expected = assertSha256Format(expectedSha256);
    const existing = await this.#signedRequest('GET', immutableKey);
    if (existing.ok) {
      const existingData = Buffer.from(await existing.arrayBuffer());
      verifyChecksum(existingData, expected);
      return { key: immutableKey, sha256Checksum: expected, byteLength: existingData.byteLength };
    }
    if (existing.status !== 404) {
      throw new BlobStorageError(`S3 immutable check failed with status ${existing.status}.`);
    }

    const stagedData = await this.readStaging(stagingKey, expected);
    const put = await this.#signedRequest('PUT', immutableKey, stagedData, {
      'content-type': 'application/octet-stream',
    });
    if (!put.ok) {
      throw new BlobStorageError(`S3 immutable promotion failed with status ${put.status}.`);
    }
    return { key: immutableKey, sha256Checksum: expected, byteLength: stagedData.byteLength };
  }

  async readImmutable(key: string, expectedSha256: string): Promise<Buffer> {
    const expected = assertSha256Format(expectedSha256);
    const response = await this.#signedRequest('GET', key);
    if (response.status === 404) throw new BlobNotFoundError();
    if (!response.ok) {
      throw new BlobStorageError(`S3 immutable read failed with status ${response.status}.`);
    }
    const data = Buffer.from(await response.arrayBuffer());
    verifyChecksum(data, expected);
    return data;
  }

  async deleteStaging(key: string): Promise<void> {
    const response = await this.#signedRequest('DELETE', key);
    if (!response.ok && response.status !== 404) {
      throw new BlobStorageError(`S3 staging delete failed with status ${response.status}.`);
    }
  }

  async cleanupAbandonedStaging(): Promise<number> {
    // Lifecycle expiration policies on the object store bucket own abandoned staging cleanup.
    return 0;
  }
}

export function createArtifactBlobStoreFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): ArtifactBlobStore | undefined {
  const s3Endpoint = env.SPECTRO_ARTIFACTS_S3_ENDPOINT;
  const s3Bucket = env.SPECTRO_ARTIFACTS_S3_BUCKET;
  if (s3Endpoint && s3Bucket) {
    const accessKeyId = env.SPECTRO_ARTIFACTS_S3_ACCESS_KEY_ID;
    const secretAccessKey = env.SPECTRO_ARTIFACTS_S3_SECRET_ACCESS_KEY;
    if (!accessKeyId || !secretAccessKey) {
      throw new Error(
        'S3 artifact storage requires SPECTRO_ARTIFACTS_S3_ACCESS_KEY_ID and SPECTRO_ARTIFACTS_S3_SECRET_ACCESS_KEY.',
      );
    }
    return new S3ArtifactBlobStore({
      endpoint: s3Endpoint,
      bucket: s3Bucket,
      region: env.SPECTRO_ARTIFACTS_S3_REGION ?? 'us-east-1',
      accessKeyId,
      secretAccessKey,
      ...(env.SPECTRO_ARTIFACTS_S3_SESSION_TOKEN === undefined
        ? {}
        : { sessionToken: env.SPECTRO_ARTIFACTS_S3_SESSION_TOKEN }),
      forcePathStyle: env.SPECTRO_ARTIFACTS_S3_FORCE_PATH_STYLE !== 'false',
      ...(env.SPECTRO_ARTIFACTS_S3_TIMEOUT_MS === undefined
        ? {}
        : { timeoutMs: Number(env.SPECTRO_ARTIFACTS_S3_TIMEOUT_MS) }),
    });
  }

  const rootDir = env.SPECTRO_ARTIFACTS_DIR;
  if (rootDir && rootDir.trim() !== '') {
    return new LocalArtifactBlobStore({ rootDir });
  }
  return undefined;
}
