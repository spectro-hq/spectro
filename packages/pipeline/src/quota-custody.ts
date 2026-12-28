import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import {
  AwsManagedQuotaCustody,
  resolveManagedQuotaCustodyConfigFromEnv,
  type ManagedQuotaCustodyConfig,
} from './managed-quota-custody.js';

/**
 * Quota custody contracts for ADR-067.
 *
 * The required managed target for live activation is AWS KMS for versioned
 * HMAC-SHA256 digest keys and Object Lock S3 (outside the database backup
 * rollback domain) for the minimum trusted policy revision and checkpoint
 * digests. PR 2 encodes that target and ships only an in-memory local test
 * adapter; no cloud client is implemented or activated.
 */
export const QUOTA_CUSTODY_TARGETS = Object.freeze({
  localTest: 'local-test',
  managed: 'aws-kms+object-lock-s3',
} as const);

export type QuotaCustodyTarget = (typeof QUOTA_CUSTODY_TARGETS)[keyof typeof QUOTA_CUSTODY_TARGETS];

export const REQUIRED_MANAGED_QUOTA_CUSTODY_TARGET = Object.freeze({
  target: QUOTA_CUSTODY_TARGETS.managed,
  digestKeys: 'aws-kms',
  policyFloorAndCheckpoints: 's3-object-lock',
  digestAlgorithm: 'hmac-sha256',
} as const);

export class QuotaCustodyUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QuotaCustodyUnavailableError';
  }
}

const DIGEST_HEX_PATTERN = /^[0-9a-f]{64}$/u;
const MIN_KEY_BYTES = 32;
const MAX_KEY_BYTES = 1024;
const MAX_VERSIONS = 64;

export interface QuotaScopeReference {
  readonly projectId: string;
  readonly environment: string;
}

export function quotaScopeKey(scope: QuotaScopeReference): string {
  validateScopeReference(scope);
  return JSON.stringify([scope.projectId, scope.environment]);
}

export interface QuotaDigestKeyCustody {
  readonly target: QuotaCustodyTarget;
  currentVersion(): Promise<number>;
  availableVersions(): Promise<readonly number[]>;
  computeMac(version: number, bytes: Uint8Array): Promise<string>;
  verifyMac(version: number, bytes: Uint8Array, digestHex: string): Promise<boolean>;
}

export interface QuotaExternalPolicyCustody {
  readonly target: QuotaCustodyTarget;
  /** Returns 0 when no independent floor has been recorded for the scope. */
  readMinimumTrustedPolicyRevision(scope: QuotaScopeReference): Promise<number>;
  readCheckpointDigest(scope: QuotaScopeReference): Promise<string | undefined>;
}

export interface QuotaCustodyPort {
  readonly target: QuotaCustodyTarget;
  readonly digestKeys: QuotaDigestKeyCustody;
  readonly policyProtection: QuotaExternalPolicyCustody;
}

export interface LocalTestQuotaCustodyOptions {
  readonly currentVersion: number;
  readonly keys: ReadonlyMap<number, Uint8Array>;
  readonly minimumTrustedPolicyRevisions?: ReadonlyMap<string, number>;
  readonly checkpointDigests?: ReadonlyMap<string, string>;
}

function validateVersion(version: number): void {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new QuotaCustodyUnavailableError('Quota digest key version is invalid.');
  }
}

function validateScopeReference(scope: QuotaScopeReference): void {
  if (
    typeof scope.projectId !== 'string' ||
    scope.projectId.length < 1 ||
    scope.projectId.length > 128 ||
    typeof scope.environment !== 'string' ||
    scope.environment.length < 1 ||
    scope.environment.length > 64
  ) {
    throw new QuotaCustodyUnavailableError('Quota custody scope reference is invalid.');
  }
}

function cloneKey(key: Uint8Array): Buffer {
  if (
    !(key instanceof Uint8Array) ||
    key.byteLength < MIN_KEY_BYTES ||
    key.byteLength > MAX_KEY_BYTES
  ) {
    throw new QuotaCustodyUnavailableError(
      'Local test digest keys must be between 32 and 1024 bytes.',
    );
  }
  return Buffer.from(key);
}

/**
 * In-memory adapter for contract and integration tests only. It never persists
 * keys, never implements cloud access, and never includes key material in
 * errors. Live activation must replace it with the managed AWS KMS + Object
 * Lock S3 custody target.
 */
export class LocalTestQuotaCustody
  implements QuotaCustodyPort, QuotaDigestKeyCustody, QuotaExternalPolicyCustody
{
  readonly target = QUOTA_CUSTODY_TARGETS.localTest;
  readonly #keys = new Map<number, Buffer>();
  readonly #policyFloors = new Map<string, number>();
  readonly #checkpointDigests = new Map<string, string>();
  #currentVersion: number;

  private constructor(options: LocalTestQuotaCustodyOptions) {
    validateVersion(options.currentVersion);
    if (options.keys.size < 1 || options.keys.size > MAX_VERSIONS) {
      throw new QuotaCustodyUnavailableError(
        'Local test custody requires between 1 and 64 digest key versions.',
      );
    }
    for (const [version, key] of options.keys) {
      validateVersion(version);
      this.#keys.set(version, cloneKey(key));
    }
    if (!this.#keys.has(options.currentVersion)) {
      throw new QuotaCustodyUnavailableError(
        'Local test custody requires a key for its current version.',
      );
    }
    this.#currentVersion = options.currentVersion;
    for (const [scopeKey, revision] of options.minimumTrustedPolicyRevisions ?? []) {
      if (!Number.isSafeInteger(revision) || revision < 1) {
        throw new QuotaCustodyUnavailableError('Trusted policy revision floor is invalid.');
      }
      this.#policyFloors.set(scopeKey, revision);
    }
    for (const [scopeKey, digest] of options.checkpointDigests ?? []) {
      if (!DIGEST_HEX_PATTERN.test(digest)) {
        throw new QuotaCustodyUnavailableError('Checkpoint digest is invalid.');
      }
      this.#checkpointDigests.set(scopeKey, digest);
    }
  }

  static create(options: LocalTestQuotaCustodyOptions): LocalTestQuotaCustody {
    return new LocalTestQuotaCustody(options);
  }

  get digestKeys(): QuotaDigestKeyCustody {
    return this;
  }

  get policyProtection(): QuotaExternalPolicyCustody {
    return this;
  }

  async currentVersion(): Promise<number> {
    return this.#currentVersion;
  }

  async availableVersions(): Promise<readonly number[]> {
    // oxlint-disable-next-line unicorn/no-array-sort -- configured TypeScript lib predates toSorted.
    return [...this.#keys.keys()].sort((left, right) => left - right);
  }

  async computeMac(version: number, bytes: Uint8Array): Promise<string> {
    validateVersion(version);
    const key = this.#keys.get(version);
    if (key === undefined) {
      throw new QuotaCustodyUnavailableError(
        `Quota digest key version ${String(version)} is unavailable.`,
      );
    }
    if (!(bytes instanceof Uint8Array)) {
      throw new QuotaCustodyUnavailableError('Quota digest input must be bytes.');
    }
    return createHmac('sha256', key).update(bytes).digest('hex');
  }

  async verifyMac(version: number, bytes: Uint8Array, digestHex: string): Promise<boolean> {
    if (!DIGEST_HEX_PATTERN.test(digestHex)) return false;
    const actual = await this.computeMac(version, bytes);
    return timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(digestHex, 'hex'));
  }

  async readMinimumTrustedPolicyRevision(scope: QuotaScopeReference): Promise<number> {
    validateScopeReference(scope);
    return this.#policyFloors.get(quotaScopeKey(scope)) ?? 0;
  }

  async readCheckpointDigest(scope: QuotaScopeReference): Promise<string | undefined> {
    validateScopeReference(scope);
    return this.#checkpointDigests.get(quotaScopeKey(scope));
  }

  /** Adds a new key version and makes it current. Test adapter operation only. */
  rotateKey(version: number, key: Uint8Array = randomBytes(32)): void {
    validateVersion(version);
    if (this.#keys.has(version)) {
      throw new QuotaCustodyUnavailableError('Quota digest key version already exists.');
    }
    if (this.#keys.size >= MAX_VERSIONS) {
      throw new QuotaCustodyUnavailableError('Local test custody version bound reached.');
    }
    this.#keys.set(version, cloneKey(key));
    this.#currentVersion = version;
  }

  /** Raises the trusted revision floor; lowering it is refused. */
  recordMinimumTrustedPolicyRevision(scope: QuotaScopeReference, revision: number): void {
    validateScopeReference(scope);
    if (!Number.isSafeInteger(revision) || revision < 1) {
      throw new QuotaCustodyUnavailableError('Trusted policy revision floor is invalid.');
    }
    const scopeKey = quotaScopeKey(scope);
    const existing = this.#policyFloors.get(scopeKey) ?? 0;
    if (revision < existing) {
      throw new QuotaCustodyUnavailableError('A trusted policy revision floor cannot be lowered.');
    }
    this.#policyFloors.set(scopeKey, revision);
  }

  recordCheckpointDigest(scope: QuotaScopeReference, digestHex: string): void {
    validateScopeReference(scope);
    if (!DIGEST_HEX_PATTERN.test(digestHex)) {
      throw new QuotaCustodyUnavailableError('Checkpoint digest is invalid.');
    }
    this.#checkpointDigests.set(quotaScopeKey(scope), digestHex);
  }
}

/**
 * Constructs the managed AWS KMS + Object Lock S3 custody adapter when given
 * complete configuration, and fails closed otherwise. No runtime path
 * activates managed custody unless its opt-in mode switch is explicitly set
 * to `enabled`.
 */
export function createManagedQuotaCustody(
  config?: ManagedQuotaCustodyConfig,
): AwsManagedQuotaCustody {
  if (config === undefined) {
    throw new QuotaCustodyUnavailableError(
      'Managed quota custody (AWS KMS + Object Lock S3) requires complete configuration.',
    );
  }
  return new AwsManagedQuotaCustody(config);
}

/**
 * Resolves and constructs the managed AWS KMS + Object Lock S3 custody adapter
 * from environment variables, failing closed on missing, invalid, or
 * `local-test` configuration.
 */
export function createManagedQuotaCustodyFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): AwsManagedQuotaCustody {
  return createManagedQuotaCustody(resolveManagedQuotaCustodyConfigFromEnv(env));
}
