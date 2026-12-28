import { createHash, createHmac } from 'node:crypto';

import {
  QUOTA_CUSTODY_TARGETS,
  QuotaCustodyUnavailableError,
  quotaScopeKey,
  type QuotaCustodyPort,
  type QuotaDigestKeyCustody,
  type QuotaExternalPolicyCustody,
  type QuotaScopeReference,
} from './quota-custody.js';

const DIGEST_HEX_PATTERN = /^[0-9a-f]{64}$/u;
const AWS_REGION_PATTERN = /^[a-z]{2}(?:-[a-z]+)+-\d+$/u;
const S3_BUCKET_PATTERN = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u;
const VERSION_KEY_PATTERN = /^[1-9][0-9]{0,4}$/u;
const OBJECT_LOCK_ENABLED_PATTERN = /<ObjectLockEnabled>\s*Enabled\s*<\/ObjectLockEnabled>/u;
const KMS_MAC_ALGORITHM = 'HMAC_SHA_256';
const KMS_TARGET_GENERATE_MAC = 'TrentService.GenerateMac';
const KMS_TARGET_VERIFY_MAC = 'TrentService.VerifyMac';
const KMS_DIGEST_DOMAIN = 'spectro-kms-hmac-sha256-v1\0';
const POLICY_PROTECTION_DOMAIN = 'spectro-policy-protection-v1\0';
const KNOWN_ANSWER_PREFIX = 'spectro-quota-custody-kat-v1:';
const DEFAULT_S3_PREFIX = 'quota-custody/';
const DEFAULT_TIMEOUT_MS = 5_000;
const MIN_TIMEOUT_MS = 500;
const MAX_TIMEOUT_MS = 30_000;
const MAX_VERSIONS = 64;
const MAX_KMS_KEY_ID_LENGTH = 2_048;
const MAX_POLICY_OBJECT_BYTES = 16_384;
const MAX_KMS_RESPONSE_BYTES = 16_384;
const MAX_VERSION_NUMBER = 65_535;
const MAC_BYTE_LENGTH = 32;

export type S3ObjectLockMode = 'COMPLIANCE' | 'GOVERNANCE';

export interface AwsCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
}

export interface ManagedQuotaKeyVersionConfig {
  readonly version: number;
  readonly kmsKeyId: string;
  readonly knownAnswerMacHex: string;
}

export interface ManagedQuotaS3ObjectLockConfig {
  readonly bucket: string;
  readonly region?: string;
  readonly endpoint?: string;
  readonly prefix?: string;
  readonly forcePathStyle?: boolean;
  readonly requiredObjectLockMode?: S3ObjectLockMode;
  readonly requireActiveObjectLock?: boolean;
  readonly allowMissingFloorForUnprovisionedScope?: boolean;
}

export interface ManagedQuotaCustodyConfig {
  readonly region: string;
  readonly credentials: AwsCredentials;
  readonly currentVersion: number;
  readonly keyVersions: readonly ManagedQuotaKeyVersionConfig[];
  readonly kmsEndpoint?: string;
  readonly s3: ManagedQuotaS3ObjectLockConfig;
  readonly timeoutMs?: number;
  readonly now?: () => Date;
  readonly fetchImpl?: typeof fetch;
}

export interface QuotaPolicyProtectionRecord {
  readonly schemaVersion: 1;
  readonly projectId: string;
  readonly environment: string;
  readonly minimumTrustedPolicyRevision: number;
  readonly checkpointDigest?: string;
  readonly digestKeyVersion: number;
  readonly mac: string;
}

interface QuotaPolicyProtectionPayload {
  readonly schemaVersion: 1;
  readonly projectId: string;
  readonly environment: string;
  readonly minimumTrustedPolicyRevision: number;
  readonly checkpointDigest?: string;
}

interface NormalizedKeyVersion {
  readonly version: number;
  readonly kmsKeyId: string;
  readonly knownAnswerMacHex: string;
}

function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

function rfc3986Encode(value: string): string {
  return encodeURIComponent(value).replaceAll(
    /[!'()*]/gu,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function formatAmzDate(date: Date): { readonly amzDate: string; readonly dateStamp: string } {
  const iso = date.toISOString().replaceAll('-', '').replaceAll(':', '');
  const amzDate = `${iso.slice(0, 15)}Z`;
  return { amzDate, dateStamp: amzDate.slice(0, 8) };
}

function validateVersion(version: number): void {
  if (!Number.isSafeInteger(version) || version < 1 || version > MAX_VERSION_NUMBER) {
    throw new QuotaCustodyUnavailableError('Quota digest key version is invalid.');
  }
}

function validateScope(scope: QuotaScopeReference): void {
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

function validatePrefix(prefix: string): string {
  if (
    prefix.length > 256 ||
    prefix.startsWith('/') ||
    prefix.includes('\\') ||
    prefix.includes('\0') ||
    prefix.includes('//')
  ) {
    throw new QuotaCustodyUnavailableError('Managed quota custody S3 prefix is invalid.');
  }
  if (prefix === '') return '';
  const segments = prefix.split('/');
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    if (segment === '.' || segment === '..') {
      throw new QuotaCustodyUnavailableError('Managed quota custody S3 prefix is invalid.');
    }
    if (segment === '' && index !== segments.length - 1) {
      throw new QuotaCustodyUnavailableError('Managed quota custody S3 prefix is invalid.');
    }
    if (segment !== '' && !/^[A-Za-z0-9._-]+$/u.test(segment)) {
      throw new QuotaCustodyUnavailableError('Managed quota custody S3 prefix is invalid.');
    }
  }
  return prefix.endsWith('/') ? prefix : `${prefix}/`;
}

function validateEndpoint(raw: string, label: string, requireHttps: boolean): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new QuotaCustodyUnavailableError(`${label} is not a valid URL.`);
  }
  if (requireHttps && parsed.protocol !== 'https:') {
    throw new QuotaCustodyUnavailableError(`${label} must use HTTPS in production.`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new QuotaCustodyUnavailableError(`${label} must use HTTP or HTTPS.`);
  }
  if (
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    throw new QuotaCustodyUnavailableError(
      `${label} must not contain credentials, query parameters, or fragments.`,
    );
  }
  return parsed;
}

function signAwsV4Request(options: {
  readonly service: 'kms' | 's3';
  readonly region: string;
  readonly method: 'GET' | 'POST';
  readonly url: URL;
  readonly canonicalUri: string;
  readonly canonicalQueryString: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly payloadHash: string;
  readonly credentials: AwsCredentials;
  readonly date: Date;
}): Record<string, string> {
  const { amzDate, dateStamp } = formatAmzDate(options.date);
  const allHeaders: Record<string, string> = {
    ...options.headers,
    host: options.url.host,
    'x-amz-content-sha256': options.payloadHash,
    'x-amz-date': amzDate,
    ...(options.credentials.sessionToken === undefined
      ? {}
      : { 'x-amz-security-token': options.credentials.sessionToken }),
  };

  const normalizedHeaders: Record<string, string> = {};
  for (const [key, value] of Object.entries(allHeaders)) {
    normalizedHeaders[key.toLowerCase()] = value.trim().replaceAll(/\s+/gu, ' ');
  }
  // oxlint-disable-next-line unicorn/no-array-sort -- configured TypeScript lib predates toSorted.
  const sortedKeys = Object.keys(normalizedHeaders).sort();
  const canonicalHeaders = sortedKeys
    .map((name) => `${name}:${normalizedHeaders[name] ?? ''}\n`)
    .join('');
  const signedHeaders = sortedKeys.join(';');
  const canonicalRequest = [
    options.method,
    options.canonicalUri,
    options.canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    options.payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${options.region}/${options.service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${options.credentials.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, options.region);
  const kService = hmacSha256(kRegion, options.service);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  const requestHeaders: Record<string, string> = {
    ...normalizedHeaders,
    authorization: `AWS4-HMAC-SHA256 Credential=${options.credentials.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
  delete requestHeaders.host;
  return requestHeaders;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function decodeBase64Exact(value: string, expectedBytes: number): Buffer | undefined {
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(value)) return undefined;
  const decoded = Buffer.from(value, 'base64');
  if (decoded.byteLength !== expectedBytes) return undefined;
  return decoded;
}

async function readBoundedBytes(
  response: Response,
  maxBytes: number,
  errorMessage: string,
): Promise<Buffer> {
  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader !== null) {
    const declaredLength = Number(contentLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      throw new QuotaCustodyUnavailableError(errorMessage);
    }
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.byteLength > maxBytes) {
    throw new QuotaCustodyUnavailableError(errorMessage);
  }
  return buffer;
}

function extractKmsErrorType(response: Response, bodyText: string): string | undefined {
  const headerType = response.headers.get('x-amzn-errortype');
  if (headerType !== null && headerType.trim().length > 0) {
    const clean = headerType.split(':')[0]?.split('#').at(-1)?.trim();
    if (clean) return clean;
  }
  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (isRecord(parsed)) {
      const errorField = parsed['__type'];
      if (typeof errorField === 'string') {
        const clean = errorField.split('#').at(-1)?.trim();
        if (clean) return clean;
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function parsePositiveIntegerEnv(raw: string, name: string, min: number, max: number): number {
  if (!/^[0-9]+$/u.test(raw)) {
    throw new QuotaCustodyUnavailableError(`${name} must be an integer.`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new QuotaCustodyUnavailableError(`${name} is out of bounds.`);
  }
  return parsed;
}

function parseKmsKeysJson(raw: string): readonly ManagedQuotaKeyVersionConfig[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new QuotaCustodyUnavailableError('SPECTRO_QUOTA_KMS_KEYS_JSON must be valid JSON.');
  }
  if (!isRecord(parsed)) {
    throw new QuotaCustodyUnavailableError('SPECTRO_QUOTA_KMS_KEYS_JSON must be a JSON object.');
  }
  const entries = Object.entries(parsed);
  if (entries.length < 1 || entries.length > MAX_VERSIONS) {
    throw new QuotaCustodyUnavailableError(
      'SPECTRO_QUOTA_KMS_KEYS_JSON must configure between 1 and 64 key versions.',
    );
  }
  const keyVersions: ManagedQuotaKeyVersionConfig[] = [];
  for (const [versionKey, value] of entries) {
    if (!VERSION_KEY_PATTERN.test(versionKey) || !isRecord(value)) {
      throw new QuotaCustodyUnavailableError(
        'SPECTRO_QUOTA_KMS_KEYS_JSON contains an invalid key version entry.',
      );
    }
    const version = Number(versionKey);
    validateVersion(version);
    const kmsKeyId = value.kmsKeyId;
    const knownAnswerMacHex = value.knownAnswerMacHex;
    if (
      typeof kmsKeyId !== 'string' ||
      kmsKeyId.trim().length < 1 ||
      kmsKeyId.length > MAX_KMS_KEY_ID_LENGTH
    ) {
      throw new QuotaCustodyUnavailableError(
        'SPECTRO_QUOTA_KMS_KEYS_JSON entry has an invalid kmsKeyId.',
      );
    }
    if (typeof knownAnswerMacHex !== 'string' || !DIGEST_HEX_PATTERN.test(knownAnswerMacHex)) {
      throw new QuotaCustodyUnavailableError(
        'SPECTRO_QUOTA_KMS_KEYS_JSON entry has an invalid knownAnswerMacHex.',
      );
    }
    keyVersions.push({
      version,
      kmsKeyId: kmsKeyId.trim(),
      knownAnswerMacHex,
    });
  }
  return keyVersions;
}

export function knownAnswerInputForVersion(version: number): Uint8Array {
  validateVersion(version);
  return new TextEncoder().encode(`${KNOWN_ANSWER_PREFIX}${String(version)}`);
}

/**
 * Compresses arbitrary digest inputs into a fixed 59-byte domain-separated
 * SHA-256 digest before calling AWS KMS HMAC operations. AWS KMS caps
 * GenerateMac/VerifyMac messages at 4,096 bytes, and hashing locally ensures
 * raw event payloads never leave the service boundary.
 */
export function prepareKmsMacMessage(bytes: Uint8Array): Buffer {
  if (!(bytes instanceof Uint8Array)) {
    throw new QuotaCustodyUnavailableError('Quota digest input must be bytes.');
  }
  return Buffer.concat([
    Buffer.from(KMS_DIGEST_DOMAIN, 'utf8'),
    createHash('sha256').update(bytes).digest(),
  ]);
}

/**
 * Deterministic domain-separated encoding for externally stored policy
 * protection records. Keys are emitted in fixed canonical order to keep
 * this module free of circular dependencies with quota-identity.ts.
 */
export function encodeQuotaPolicyProtectionPayload(
  payload: QuotaPolicyProtectionPayload,
): Uint8Array {
  if (payload.schemaVersion !== 1) {
    throw new QuotaCustodyUnavailableError('Quota policy protection schema version is invalid.');
  }
  validateScope({ projectId: payload.projectId, environment: payload.environment });
  if (
    !Number.isSafeInteger(payload.minimumTrustedPolicyRevision) ||
    payload.minimumTrustedPolicyRevision < 1
  ) {
    throw new QuotaCustodyUnavailableError('Trusted policy revision floor is invalid.');
  }
  if (
    payload.checkpointDigest !== undefined &&
    !DIGEST_HEX_PATTERN.test(payload.checkpointDigest)
  ) {
    throw new QuotaCustodyUnavailableError('Checkpoint digest is invalid.');
  }

  const fields = [
    ...(payload.checkpointDigest === undefined
      ? []
      : [`"checkpointDigest":${JSON.stringify(payload.checkpointDigest)}`]),
    `"environment":${JSON.stringify(payload.environment)}`,
    `"minimumTrustedPolicyRevision":${JSON.stringify(payload.minimumTrustedPolicyRevision)}`,
    `"projectId":${JSON.stringify(payload.projectId)}`,
    '"schemaVersion":1',
  ];
  return Buffer.from(`${POLICY_PROTECTION_DOMAIN}{${fields.join(',')}}`, 'utf8');
}

export async function assertTrustedPolicyRevision(
  policyProtection: QuotaExternalPolicyCustody,
  scope: QuotaScopeReference,
  policyRevision: number,
): Promise<number> {
  validateScope(scope);
  if (!Number.isSafeInteger(policyRevision) || policyRevision < 1) {
    throw new QuotaCustodyUnavailableError('Quota policy revision is invalid.');
  }
  const floor = await policyProtection.readMinimumTrustedPolicyRevision(scope);
  if (!Number.isSafeInteger(floor) || floor < 0) {
    throw new QuotaCustodyUnavailableError('Trusted policy revision floor is invalid.');
  }
  if (policyRevision < floor) {
    throw new QuotaCustodyUnavailableError(
      'Quota policy revision is below the externally protected trusted floor.',
    );
  }
  return floor;
}

export function resolveManagedQuotaCustodyConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): ManagedQuotaCustodyConfig {
  const provider = env.SPECTRO_QUOTA_CUSTODY_PROVIDER?.trim();
  if (provider !== undefined && provider.length > 0 && provider !== QUOTA_CUSTODY_TARGETS.managed) {
    throw new QuotaCustodyUnavailableError(
      'SPECTRO_QUOTA_CUSTODY_PROVIDER must be aws-kms+object-lock-s3.',
    );
  }

  const isProduction = env.NODE_ENV === 'production';
  const region = env.SPECTRO_QUOTA_KMS_REGION?.trim();
  if (!region || !AWS_REGION_PATTERN.test(region)) {
    throw new QuotaCustodyUnavailableError(
      'Managed quota custody requires a valid SPECTRO_QUOTA_KMS_REGION.',
    );
  }

  const currentVersionRaw = env.SPECTRO_QUOTA_KMS_CURRENT_VERSION?.trim();
  if (!currentVersionRaw) {
    throw new QuotaCustodyUnavailableError(
      'Managed quota custody requires SPECTRO_QUOTA_KMS_CURRENT_VERSION.',
    );
  }
  const currentVersion = parsePositiveIntegerEnv(
    currentVersionRaw,
    'SPECTRO_QUOTA_KMS_CURRENT_VERSION',
    1,
    MAX_VERSION_NUMBER,
  );

  const keysJson = env.SPECTRO_QUOTA_KMS_KEYS_JSON?.trim();
  if (!keysJson) {
    throw new QuotaCustodyUnavailableError(
      'Managed quota custody requires SPECTRO_QUOTA_KMS_KEYS_JSON.',
    );
  }
  const keyVersions = parseKmsKeysJson(keysJson);
  if (!keyVersions.some((entry) => entry.version === currentVersion)) {
    throw new QuotaCustodyUnavailableError(
      'SPECTRO_QUOTA_KMS_KEYS_JSON must include the current digest key version.',
    );
  }

  const kmsEndpointRaw = env.SPECTRO_QUOTA_KMS_ENDPOINT?.trim();
  const kmsEndpoint =
    kmsEndpointRaw && kmsEndpointRaw.length > 0
      ? validateEndpoint(kmsEndpointRaw, 'SPECTRO_QUOTA_KMS_ENDPOINT', isProduction).toString()
      : undefined;

  const s3Bucket = env.SPECTRO_QUOTA_S3_BUCKET?.trim();
  if (!s3Bucket || !S3_BUCKET_PATTERN.test(s3Bucket)) {
    throw new QuotaCustodyUnavailableError(
      'Managed quota custody requires a valid SPECTRO_QUOTA_S3_BUCKET.',
    );
  }

  const s3RegionRaw = env.SPECTRO_QUOTA_S3_REGION?.trim();
  const s3Region = s3RegionRaw && s3RegionRaw.length > 0 ? s3RegionRaw : region;
  if (!AWS_REGION_PATTERN.test(s3Region)) {
    throw new QuotaCustodyUnavailableError(
      'Managed quota custody requires a valid SPECTRO_QUOTA_S3_REGION.',
    );
  }

  const s3EndpointRaw = env.SPECTRO_QUOTA_S3_ENDPOINT?.trim();
  const s3Endpoint =
    s3EndpointRaw && s3EndpointRaw.length > 0
      ? validateEndpoint(s3EndpointRaw, 'SPECTRO_QUOTA_S3_ENDPOINT', isProduction).toString()
      : undefined;

  const s3PrefixRaw = env.SPECTRO_QUOTA_S3_PREFIX;
  const s3Prefix =
    s3PrefixRaw === undefined || s3PrefixRaw.trim() === ''
      ? DEFAULT_S3_PREFIX
      : validatePrefix(s3PrefixRaw.trim());

  const forcePathStyleRaw = env.SPECTRO_QUOTA_S3_FORCE_PATH_STYLE?.trim();
  let forcePathStyle = s3Endpoint !== undefined;
  if (forcePathStyleRaw !== undefined && forcePathStyleRaw.length > 0) {
    if (forcePathStyleRaw === 'true') {
      forcePathStyle = true;
    } else if (forcePathStyleRaw === 'false') {
      forcePathStyle = false;
    } else {
      throw new QuotaCustodyUnavailableError(
        'SPECTRO_QUOTA_S3_FORCE_PATH_STYLE must be true or false.',
      );
    }
  }

  const lockModeRaw = env.SPECTRO_QUOTA_S3_OBJECT_LOCK_MODE?.trim();
  let requiredObjectLockMode: S3ObjectLockMode = 'COMPLIANCE';
  if (lockModeRaw !== undefined && lockModeRaw.length > 0) {
    if (lockModeRaw !== 'COMPLIANCE' && lockModeRaw !== 'GOVERNANCE') {
      throw new QuotaCustodyUnavailableError(
        'SPECTRO_QUOTA_S3_OBJECT_LOCK_MODE must be COMPLIANCE or GOVERNANCE.',
      );
    }
    if (isProduction && lockModeRaw !== 'COMPLIANCE') {
      throw new QuotaCustodyUnavailableError(
        'Production managed quota custody requires S3 Object Lock COMPLIANCE mode.',
      );
    }
    requiredObjectLockMode = lockModeRaw;
  }

  const accessKeyId = env.SPECTRO_QUOTA_AWS_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.SPECTRO_QUOTA_AWS_SECRET_ACCESS_KEY?.trim();
  if (!accessKeyId || !secretAccessKey) {
    throw new QuotaCustodyUnavailableError(
      'Managed quota custody requires SPECTRO_QUOTA_AWS_ACCESS_KEY_ID and SPECTRO_QUOTA_AWS_SECRET_ACCESS_KEY.',
    );
  }
  const sessionTokenRaw = env.SPECTRO_QUOTA_AWS_SESSION_TOKEN?.trim();
  const sessionToken = sessionTokenRaw && sessionTokenRaw.length > 0 ? sessionTokenRaw : undefined;

  const timeoutRaw = env.SPECTRO_QUOTA_CUSTODY_TIMEOUT_MS?.trim();
  const timeoutMs =
    timeoutRaw && timeoutRaw.length > 0
      ? parsePositiveIntegerEnv(
          timeoutRaw,
          'SPECTRO_QUOTA_CUSTODY_TIMEOUT_MS',
          MIN_TIMEOUT_MS,
          MAX_TIMEOUT_MS,
        )
      : DEFAULT_TIMEOUT_MS;

  return {
    region,
    credentials: {
      accessKeyId,
      secretAccessKey,
      ...(sessionToken === undefined ? {} : { sessionToken }),
    },
    currentVersion,
    keyVersions,
    ...(kmsEndpoint === undefined ? {} : { kmsEndpoint }),
    s3: {
      bucket: s3Bucket,
      region: s3Region,
      ...(s3Endpoint === undefined ? {} : { endpoint: s3Endpoint }),
      prefix: s3Prefix,
      forcePathStyle,
      requiredObjectLockMode,
      requireActiveObjectLock: true,
      allowMissingFloorForUnprovisionedScope: false,
    },
    timeoutMs,
  };
}

/**
 * AWS KMS + S3 Object Lock adapter for ADR-067 quota custody.
 *
 * Uses Node's built-in `node:crypto` SigV4 signing and `fetch` with bounded
 * timeouts to avoid pulling AWS SDK dependencies into the repository. Every
 * error path fails closed and never exposes AWS credentials, Authorization
 * headers, or raw payloads.
 */
export class AwsManagedQuotaCustody
  implements QuotaCustodyPort, QuotaDigestKeyCustody, QuotaExternalPolicyCustody
{
  readonly target = QUOTA_CUSTODY_TARGETS.managed;
  readonly #region: string;
  readonly #kmsEndpoint: URL;
  readonly #credentials: AwsCredentials;
  readonly #currentVersion: number;
  readonly #keyVersions = new Map<number, NormalizedKeyVersion>();
  readonly #s3Bucket: string;
  readonly #s3Region: string;
  readonly #s3Endpoint: URL;
  readonly #s3Prefix: string;
  readonly #s3ForcePathStyle: boolean;
  readonly #requiredObjectLockMode: S3ObjectLockMode;
  readonly #requireActiveObjectLock: boolean;
  readonly #allowMissingFloorForUnprovisionedScope: boolean;
  readonly #timeoutMs: number;
  readonly #now: () => Date;
  readonly #fetchImpl: typeof fetch;
  readonly #verifiedVersions = new Set<number>();
  readonly #inFlightVerifications = new Map<number, Promise<void>>();
  readonly #observedFloors = new Map<string, number>();

  constructor(config: ManagedQuotaCustodyConfig) {
    if (!AWS_REGION_PATTERN.test(config.region)) {
      throw new QuotaCustodyUnavailableError('Managed quota custody KMS region is invalid.');
    }
    if (
      !config.credentials ||
      typeof config.credentials.accessKeyId !== 'string' ||
      config.credentials.accessKeyId.trim().length < 1 ||
      typeof config.credentials.secretAccessKey !== 'string' ||
      config.credentials.secretAccessKey.trim().length < 1
    ) {
      throw new QuotaCustodyUnavailableError('Managed quota custody AWS credentials are missing.');
    }
    validateVersion(config.currentVersion);
    if (
      !Array.isArray(config.keyVersions) ||
      config.keyVersions.length < 1 ||
      config.keyVersions.length > MAX_VERSIONS
    ) {
      throw new QuotaCustodyUnavailableError(
        'Managed quota custody requires between 1 and 64 digest key versions.',
      );
    }
    for (const entry of config.keyVersions) {
      validateVersion(entry.version);
      if (this.#keyVersions.has(entry.version)) {
        throw new QuotaCustodyUnavailableError('Duplicate managed quota digest key version.');
      }
      if (
        typeof entry.kmsKeyId !== 'string' ||
        entry.kmsKeyId.trim().length < 1 ||
        entry.kmsKeyId.length > MAX_KMS_KEY_ID_LENGTH
      ) {
        throw new QuotaCustodyUnavailableError('Managed quota custody KMS key ID is invalid.');
      }
      if (
        typeof entry.knownAnswerMacHex !== 'string' ||
        !DIGEST_HEX_PATTERN.test(entry.knownAnswerMacHex)
      ) {
        throw new QuotaCustodyUnavailableError(
          'Managed quota custody known-answer digest is invalid.',
        );
      }
      this.#keyVersions.set(entry.version, {
        version: entry.version,
        kmsKeyId: entry.kmsKeyId.trim(),
        knownAnswerMacHex: entry.knownAnswerMacHex,
      });
    }
    if (!this.#keyVersions.has(config.currentVersion)) {
      throw new QuotaCustodyUnavailableError(
        'Managed quota custody requires configuration for its current key version.',
      );
    }

    if (!S3_BUCKET_PATTERN.test(config.s3.bucket)) {
      throw new QuotaCustodyUnavailableError('Managed quota custody S3 bucket is invalid.');
    }
    const s3Region = config.s3.region ?? config.region;
    if (!AWS_REGION_PATTERN.test(s3Region)) {
      throw new QuotaCustodyUnavailableError('Managed quota custody S3 region is invalid.');
    }
    const s3Prefix =
      config.s3.prefix === undefined ? DEFAULT_S3_PREFIX : validatePrefix(config.s3.prefix);
    const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < MIN_TIMEOUT_MS ||
      timeoutMs > MAX_TIMEOUT_MS
    ) {
      throw new QuotaCustodyUnavailableError('Managed quota custody timeout is out of bounds.');
    }

    const kmsEndpointRaw = config.kmsEndpoint ?? `https://kms.${config.region}.amazonaws.com`;
    const s3EndpointRaw = config.s3.endpoint ?? `https://s3.${s3Region}.amazonaws.com`;

    this.#region = config.region;
    this.#kmsEndpoint = validateEndpoint(kmsEndpointRaw, 'KMS endpoint', false);
    this.#credentials = {
      accessKeyId: config.credentials.accessKeyId.trim(),
      secretAccessKey: config.credentials.secretAccessKey.trim(),
      ...(config.credentials.sessionToken === undefined
        ? {}
        : { sessionToken: config.credentials.sessionToken.trim() }),
    };
    this.#currentVersion = config.currentVersion;
    this.#s3Bucket = config.s3.bucket;
    this.#s3Region = s3Region;
    this.#s3Endpoint = validateEndpoint(s3EndpointRaw, 'S3 endpoint', false);
    this.#s3Prefix = s3Prefix;
    this.#s3ForcePathStyle = config.s3.forcePathStyle ?? config.s3.endpoint !== undefined;
    this.#requiredObjectLockMode = config.s3.requiredObjectLockMode ?? 'COMPLIANCE';
    this.#requireActiveObjectLock = config.s3.requireActiveObjectLock ?? true;
    this.#allowMissingFloorForUnprovisionedScope =
      config.s3.allowMissingFloorForUnprovisionedScope ?? false;
    this.#timeoutMs = timeoutMs;
    this.#now = config.now ?? (() => new Date());
    this.#fetchImpl = config.fetchImpl ?? fetch;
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
    return [...this.#keyVersions.keys()].sort((left, right) => left - right);
  }

  async #kmsRequest(target: string, body: Record<string, unknown>): Promise<Response> {
    const serialized = JSON.stringify(body);
    const payloadBytes = Buffer.from(serialized, 'utf8');
    const url = new URL(this.#kmsEndpoint.toString());
    if (url.pathname === '') url.pathname = '/';
    const canonicalUri = url.pathname;
    const headers = signAwsV4Request({
      service: 'kms',
      region: this.#region,
      method: 'POST',
      url,
      canonicalUri,
      canonicalQueryString: '',
      headers: {
        'content-type': 'application/x-amz-json-1.1',
        'x-amz-target': target,
      },
      payloadHash: sha256Hex(payloadBytes),
      credentials: this.#credentials,
      date: this.#now(),
    });

    try {
      return await this.#fetchImpl(url.toString(), {
        method: 'POST',
        headers,
        body: payloadBytes,
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch {
      throw new QuotaCustodyUnavailableError('AWS KMS custody request failed or timed out.');
    }
  }

  async #s3Get(
    objectKey: string | undefined,
    query: Readonly<Record<string, string>> = {},
  ): Promise<Response> {
    const url = new URL(this.#s3Endpoint.toString());
    const basePath = url.pathname.replace(/\/+$/u, '');
    const encodedKey =
      objectKey === undefined ? undefined : objectKey.split('/').map(rfc3986Encode).join('/');
    let canonicalUri: string;
    if (this.#s3ForcePathStyle) {
      canonicalUri =
        encodedKey === undefined
          ? `${basePath}/${rfc3986Encode(this.#s3Bucket)}`
          : `${basePath}/${rfc3986Encode(this.#s3Bucket)}/${encodedKey}`;
    } else {
      url.hostname = `${this.#s3Bucket}.${url.hostname}`;
      canonicalUri = encodedKey === undefined ? '/' : `/${encodedKey}`;
    }
    url.pathname = canonicalUri;

    const queryPairs = Object.entries(query)
      .map(([k, v]) => [rfc3986Encode(k), rfc3986Encode(v)] as const)
      // oxlint-disable-next-line unicorn/no-array-sort -- configured TypeScript lib predates toSorted.
      .sort(([leftKey, leftVal], [rightKey, rightVal]) =>
        leftKey === rightKey ? leftVal.localeCompare(rightVal) : leftKey.localeCompare(rightKey),
      );
    const canonicalQueryString = queryPairs.map(([k, v]) => `${k}=${v}`).join('&');
    if (canonicalQueryString.length > 0) {
      url.search = canonicalQueryString;
    }

    const headers = signAwsV4Request({
      service: 's3',
      region: this.#s3Region,
      method: 'GET',
      url,
      canonicalUri,
      canonicalQueryString,
      headers: {},
      payloadHash: sha256Hex(''),
      credentials: this.#credentials,
      date: this.#now(),
    });

    try {
      return await this.#fetchImpl(url.toString(), {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch {
      throw new QuotaCustodyUnavailableError(
        'AWS S3 Object Lock custody request failed or timed out.',
      );
    }
  }

  #getKeyConfig(version: number): NormalizedKeyVersion {
    validateVersion(version);
    const config = this.#keyVersions.get(version);
    if (config === undefined) {
      throw new QuotaCustodyUnavailableError(
        `Quota digest key version ${String(version)} is unavailable.`,
      );
    }
    return config;
  }

  async #rawVerifyMac(
    config: NormalizedKeyVersion,
    bytes: Uint8Array,
    digestHex: string,
  ): Promise<boolean> {
    if (!DIGEST_HEX_PATTERN.test(digestHex)) return false;
    const message = prepareKmsMacMessage(bytes);
    const mac = Buffer.from(digestHex, 'hex');
    const response = await this.#kmsRequest(KMS_TARGET_VERIFY_MAC, {
      KeyId: config.kmsKeyId,
      MacAlgorithm: KMS_MAC_ALGORITHM,
      Message: message.toString('base64'),
      Mac: mac.toString('base64'),
    });

    const bodyBuffer = await readBoundedBytes(
      response,
      MAX_KMS_RESPONSE_BYTES,
      'AWS KMS VerifyMac response exceeded the maximum size.',
    );
    const bodyText = bodyBuffer.toString('utf8');

    if (response.status === 400) {
      const errorType = extractKmsErrorType(response, bodyText);
      if (errorType === 'KMSInvalidMacException') {
        return false;
      }
      throw new QuotaCustodyUnavailableError('AWS KMS VerifyMac rejected the request.');
    }
    if (!response.ok) {
      throw new QuotaCustodyUnavailableError(
        `AWS KMS VerifyMac failed with status ${String(response.status)}.`,
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      throw new QuotaCustodyUnavailableError('AWS KMS VerifyMac returned invalid JSON.');
    }
    if (
      !isRecord(parsed) ||
      typeof parsed.MacValid !== 'boolean' ||
      parsed.MacAlgorithm !== KMS_MAC_ALGORITHM
    ) {
      throw new QuotaCustodyUnavailableError('AWS KMS VerifyMac returned an invalid payload.');
    }
    return parsed.MacValid;
  }

  async #ensureVersionVerified(version: number): Promise<NormalizedKeyVersion> {
    const config = this.#getKeyConfig(version);
    if (this.#verifiedVersions.has(version)) {
      return config;
    }
    let inFlight = this.#inFlightVerifications.get(version);
    if (inFlight === undefined) {
      inFlight = (async () => {
        const valid = await this.#rawVerifyMac(
          config,
          knownAnswerInputForVersion(version),
          config.knownAnswerMacHex,
        );
        if (!valid) {
          throw new QuotaCustodyUnavailableError(
            `Quota digest key version ${String(version)} failed known-answer verification.`,
          );
        }
        this.#verifiedVersions.add(version);
      })();
      this.#inFlightVerifications.set(version, inFlight);
    }
    try {
      await inFlight;
    } finally {
      this.#inFlightVerifications.delete(version);
    }
    return config;
  }

  async verifyKnownAnswers(): Promise<void> {
    const versions = await this.availableVersions();
    for (const version of versions) {
      // oxlint-disable-next-line no-await-in-loop -- fail fast on the first unverified key version.
      await this.#ensureVersionVerified(version);
    }
  }

  async verifyObjectLockBucket(): Promise<void> {
    const response = await this.#s3Get(undefined, { 'object-lock': '' });
    if (!response.ok) {
      throw new QuotaCustodyUnavailableError(
        `AWS S3 Object Lock configuration check failed with status ${String(response.status)}.`,
      );
    }
    const bodyBuffer = await readBoundedBytes(
      response,
      MAX_POLICY_OBJECT_BYTES,
      'AWS S3 Object Lock configuration response exceeded the maximum size.',
    );
    const bodyText = bodyBuffer.toString('utf8');
    if (!OBJECT_LOCK_ENABLED_PATTERN.test(bodyText)) {
      throw new QuotaCustodyUnavailableError(
        'Managed quota custody S3 bucket does not have Object Lock enabled.',
      );
    }
  }

  async verifyStartup(): Promise<void> {
    await this.verifyKnownAnswers();
    await this.verifyObjectLockBucket();
  }

  async computeMac(version: number, bytes: Uint8Array): Promise<string> {
    const config = await this.#ensureVersionVerified(version);
    const message = prepareKmsMacMessage(bytes);
    const response = await this.#kmsRequest(KMS_TARGET_GENERATE_MAC, {
      KeyId: config.kmsKeyId,
      MacAlgorithm: KMS_MAC_ALGORITHM,
      Message: message.toString('base64'),
    });
    if (!response.ok) {
      throw new QuotaCustodyUnavailableError(
        `AWS KMS GenerateMac failed with status ${String(response.status)}.`,
      );
    }
    const bodyBuffer = await readBoundedBytes(
      response,
      MAX_KMS_RESPONSE_BYTES,
      'AWS KMS GenerateMac response exceeded the maximum size.',
    );
    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyBuffer.toString('utf8'));
    } catch {
      throw new QuotaCustodyUnavailableError('AWS KMS GenerateMac returned invalid JSON.');
    }
    if (
      !isRecord(parsed) ||
      typeof parsed.Mac !== 'string' ||
      parsed.MacAlgorithm !== KMS_MAC_ALGORITHM
    ) {
      throw new QuotaCustodyUnavailableError('AWS KMS GenerateMac returned an invalid payload.');
    }
    const decoded = decodeBase64Exact(parsed.Mac, MAC_BYTE_LENGTH);
    if (decoded === undefined) {
      throw new QuotaCustodyUnavailableError('AWS KMS GenerateMac returned an invalid MAC length.');
    }
    return decoded.toString('hex');
  }

  async verifyMac(version: number, bytes: Uint8Array, digestHex: string): Promise<boolean> {
    if (!DIGEST_HEX_PATTERN.test(digestHex)) return false;
    const config = await this.#ensureVersionVerified(version);
    return this.#rawVerifyMac(config, bytes, digestHex);
  }

  #assertObjectLockHeaders(headers: Headers): void {
    const versionId = headers.get('x-amz-version-id')?.trim();
    if (!versionId) {
      throw new QuotaCustodyUnavailableError(
        'Quota policy protection object is missing its S3 version ID.',
      );
    }

    const modeRaw = headers.get('x-amz-object-lock-mode')?.trim();
    if (modeRaw !== undefined && modeRaw.length > 0) {
      if (modeRaw !== 'COMPLIANCE' && modeRaw !== 'GOVERNANCE') {
        throw new QuotaCustodyUnavailableError(
          'Quota policy protection object has an unknown Object Lock mode.',
        );
      }
      if (this.#requiredObjectLockMode === 'COMPLIANCE' && modeRaw !== 'COMPLIANCE') {
        throw new QuotaCustodyUnavailableError(
          'Quota policy protection object requires COMPLIANCE Object Lock mode.',
        );
      }
    }

    const legalHoldRaw = headers.get('x-amz-object-lock-legal-hold')?.trim();
    if (
      legalHoldRaw !== undefined &&
      legalHoldRaw.length > 0 &&
      legalHoldRaw !== 'ON' &&
      legalHoldRaw !== 'OFF'
    ) {
      throw new QuotaCustodyUnavailableError(
        'Quota policy protection object has an invalid legal-hold state.',
      );
    }

    if (!this.#requireActiveObjectLock) {
      return;
    }

    const hasLegalHold = legalHoldRaw === 'ON';
    const retainUntilRaw = headers.get('x-amz-object-lock-retain-until-date')?.trim();
    let hasFutureRetention = false;
    if (
      modeRaw !== undefined &&
      modeRaw.length > 0 &&
      retainUntilRaw !== undefined &&
      retainUntilRaw.length > 0
    ) {
      const retainUntilMs = Date.parse(retainUntilRaw);
      if (Number.isFinite(retainUntilMs) && retainUntilMs > this.#now().getTime()) {
        hasFutureRetention = true;
      }
    }

    if (!hasFutureRetention && !hasLegalHold) {
      throw new QuotaCustodyUnavailableError(
        'Quota policy protection object lacks active S3 Object Lock protection.',
      );
    }
  }

  #parsePolicyProtectionRecord(
    bodyText: string,
    scope: QuotaScopeReference,
  ): QuotaPolicyProtectionRecord {
    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      throw new QuotaCustodyUnavailableError('Quota policy protection record is not valid JSON.');
    }
    if (!isRecord(parsed) || parsed.schemaVersion !== 1) {
      throw new QuotaCustodyUnavailableError('Quota policy protection record schema is invalid.');
    }
    if (parsed.projectId !== scope.projectId || parsed.environment !== scope.environment) {
      throw new QuotaCustodyUnavailableError(
        'Quota policy protection record scope does not match the requested scope.',
      );
    }
    const minimumTrustedPolicyRevision = parsed.minimumTrustedPolicyRevision;
    if (
      typeof minimumTrustedPolicyRevision !== 'number' ||
      !Number.isSafeInteger(minimumTrustedPolicyRevision) ||
      minimumTrustedPolicyRevision < 1
    ) {
      throw new QuotaCustodyUnavailableError(
        'Quota policy protection record has an invalid revision floor.',
      );
    }
    const checkpointDigest = parsed.checkpointDigest;
    if (
      checkpointDigest !== undefined &&
      (typeof checkpointDigest !== 'string' || !DIGEST_HEX_PATTERN.test(checkpointDigest))
    ) {
      throw new QuotaCustodyUnavailableError(
        'Quota policy protection record has an invalid checkpoint digest.',
      );
    }
    const digestKeyVersion = parsed.digestKeyVersion;
    if (typeof digestKeyVersion !== 'number') {
      throw new QuotaCustodyUnavailableError(
        'Quota policy protection record has an invalid digest key version.',
      );
    }
    validateVersion(digestKeyVersion);
    const mac = parsed.mac;
    if (typeof mac !== 'string' || !DIGEST_HEX_PATTERN.test(mac)) {
      throw new QuotaCustodyUnavailableError('Quota policy protection record has an invalid MAC.');
    }

    return {
      schemaVersion: 1,
      projectId: parsed.projectId,
      environment: parsed.environment,
      minimumTrustedPolicyRevision,
      ...(checkpointDigest === undefined ? {} : { checkpointDigest }),
      digestKeyVersion,
      mac,
    };
  }

  async #readPolicyProtection(
    scope: QuotaScopeReference,
  ): Promise<QuotaPolicyProtectionRecord | undefined> {
    validateScope(scope);
    const scopeKey = quotaScopeKey(scope);
    const objectKey = `${this.#s3Prefix}scopes/${sha256Hex(scopeKey)}/policy-protection.json`;
    const response = await this.#s3Get(objectKey);

    if (response.status === 404) {
      if (this.#observedFloors.has(scopeKey) || !this.#allowMissingFloorForUnprovisionedScope) {
        throw new QuotaCustodyUnavailableError(
          'Quota policy protection record is missing from S3 Object Lock custody.',
        );
      }
      return undefined;
    }
    if (!response.ok) {
      throw new QuotaCustodyUnavailableError(
        `AWS S3 policy protection read failed with status ${String(response.status)}.`,
      );
    }

    this.#assertObjectLockHeaders(response.headers);
    const bodyBuffer = await readBoundedBytes(
      response,
      MAX_POLICY_OBJECT_BYTES,
      'Quota policy protection record exceeded the maximum size.',
    );
    const record = this.#parsePolicyProtectionRecord(bodyBuffer.toString('utf8'), scope);
    const payloadBytes = encodeQuotaPolicyProtectionPayload({
      schemaVersion: 1,
      projectId: record.projectId,
      environment: record.environment,
      minimumTrustedPolicyRevision: record.minimumTrustedPolicyRevision,
      ...(record.checkpointDigest === undefined
        ? {}
        : { checkpointDigest: record.checkpointDigest }),
    });
    const macValid = await this.verifyMac(record.digestKeyVersion, payloadBytes, record.mac);
    if (!macValid) {
      throw new QuotaCustodyUnavailableError(
        'Quota policy protection record failed AWS KMS MAC verification.',
      );
    }

    const previousFloor = this.#observedFloors.get(scopeKey);
    if (previousFloor !== undefined && record.minimumTrustedPolicyRevision < previousFloor) {
      throw new QuotaCustodyUnavailableError(
        'Quota policy protection revision floor regressed below an observed value.',
      );
    }
    this.#observedFloors.set(scopeKey, record.minimumTrustedPolicyRevision);
    return record;
  }

  async readMinimumTrustedPolicyRevision(scope: QuotaScopeReference): Promise<number> {
    const record = await this.#readPolicyProtection(scope);
    return record?.minimumTrustedPolicyRevision ?? 0;
  }

  async readCheckpointDigest(scope: QuotaScopeReference): Promise<string | undefined> {
    const record = await this.#readPolicyProtection(scope);
    return record?.checkpointDigest;
  }

  async verifyPolicyRevision(scope: QuotaScopeReference, policyRevision: number): Promise<number> {
    return assertTrustedPolicyRevision(this, scope, policyRevision);
  }
}
