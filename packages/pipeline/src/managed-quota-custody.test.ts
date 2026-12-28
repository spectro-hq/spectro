import { createHmac } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import {
  AwsManagedQuotaCustody,
  assertTrustedPolicyRevision,
  encodeQuotaPolicyProtectionPayload,
  knownAnswerInputForVersion,
  prepareKmsMacMessage,
  resolveManagedQuotaCustodyConfigFromEnv,
  type ManagedQuotaCustodyConfig,
} from './managed-quota-custody.js';
import {
  QUOTA_CUSTODY_TARGETS,
  QuotaCustodyUnavailableError,
  createManagedQuotaCustody,
  createManagedQuotaCustodyFromEnv,
} from './quota-custody.js';

const KEY_V1 = Buffer.from('managed-custody-mock-kms-key-v1-0123456789');
const KEY_V2 = Buffer.from('managed-custody-mock-kms-key-v2-9876543210');
const KMS_KEY_ID_V1 = 'arn:aws:kms:us-east-1:111122223333:key/11111111-1111-1111-1111-111111111111';
const KMS_KEY_ID_V2 = 'arn:aws:kms:us-east-1:111122223333:key/22222222-2222-2222-2222-222222222222';
const BARE_KEY_UUID = '33333333-3333-3333-3333-333333333333';
const MRK_KEY_ID = 'mrk-0123456789abcdef0123456789abcdef';
const ACCESS_KEY = 'AKIAFAKEACCESSKEY12345';
const SECRET_KEY = 'FAKE_SECRET_ACCESS_KEY_DO_NOT_LEAK_98765';
const SESSION_TOKEN = 'FAKE_SESSION_TOKEN_DO_NOT_LEAK_ABCDEF';
const BUCKET = 'spectro-quota-custody-test';
const SCOPE = { projectId: 'prj_alpha', environment: 'production' };
const FIXED_NOW = new Date('2026-12-28T03:00:00.000Z');
const FUTURE_RETAIN = '2028-01-01T00:00:00.000Z';
const PAST_RETAIN = '2025-01-01T00:00:00.000Z';

function computeKmsStyleMacHex(key: Buffer, bytes: Uint8Array): string {
  const message = prepareKmsMacMessage(bytes);
  return createHmac('sha256', key).update(message).digest('hex');
}

const KAT_V1 = computeKmsStyleMacHex(KEY_V1, knownAnswerInputForVersion(1));
const KAT_V2 = computeKmsStyleMacHex(KEY_V2, knownAnswerInputForVersion(2));

interface RecordedRequest {
  readonly url: string;
  readonly method: string;
  readonly redirect: string | undefined;
  readonly headers: Record<string, string>;
  readonly bodyText: string;
}

interface MockStoredVersion {
  readonly versionId: string;
  readonly isLatest: boolean;
  readonly record: Record<string, unknown>;
  readonly headers?: Record<string, string>;
  readonly status?: number;
}

interface MockAwsOptions {
  readonly keys?: ReadonlyMap<string, Buffer>;
  readonly objectLockConfigXml?: string;
  readonly objectLockConfigStatus?: number;
  readonly versions?: readonly MockStoredVersion[];
  readonly deleteMarkers?: readonly { readonly versionId: string; readonly isLatest: boolean }[];
  readonly policyRecord?: Record<string, unknown> | null;
  readonly policyHeaders?: Record<string, string>;
  readonly policyStatus?: number;
  readonly kmsOverride?: (
    target: string,
    payload: Record<string, unknown>,
  ) => Response | undefined | Promise<Response | undefined>;
  readonly s3Override?: (url: URL) => Response | undefined | Promise<Response | undefined>;
}

function defaultPolicyHeaders(
  versionId = 'ver_00001',
  overrides: Record<string, string> = {},
): Record<string, string> {
  return {
    'x-amz-version-id': versionId,
    'x-amz-object-lock-mode': 'COMPLIANCE',
    'x-amz-object-lock-retain-until-date': FUTURE_RETAIN,
    ...overrides,
  };
}

function makeSignedPolicyRecord(
  revision: number,
  options: {
    readonly checkpointDigest?: string;
    readonly keyVersion?: number;
    readonly key?: Buffer;
    readonly projectId?: string;
    readonly environment?: string;
    readonly macOverride?: string;
  } = {},
): Record<string, unknown> {
  const projectId = options.projectId ?? SCOPE.projectId;
  const environment = options.environment ?? SCOPE.environment;
  const keyVersion = options.keyVersion ?? 2;
  const key = options.key ?? (keyVersion === 1 ? KEY_V1 : KEY_V2);
  const payload = encodeQuotaPolicyProtectionPayload({
    schemaVersion: 1,
    projectId,
    environment,
    minimumTrustedPolicyRevision: revision,
    ...(options.checkpointDigest === undefined
      ? {}
      : { checkpointDigest: options.checkpointDigest }),
  });
  return {
    schemaVersion: 1,
    projectId,
    environment,
    minimumTrustedPolicyRevision: revision,
    ...(options.checkpointDigest === undefined
      ? {}
      : { checkpointDigest: options.checkpointDigest }),
    digestKeyVersion: keyVersion,
    mac: options.macOverride ?? computeKmsStyleMacHex(key, payload),
  };
}

function buildListVersionsXml(
  key: string,
  versions: readonly { readonly versionId: string; readonly isLatest: boolean }[],
  deleteMarkers: readonly { readonly versionId: string; readonly isLatest: boolean }[] = [],
  pagination?: {
    readonly isTruncated: boolean;
    readonly nextKeyMarker?: string;
    readonly nextVersionIdMarker?: string;
  },
): string {
  const versionXml = versions
    .map(
      (entry) =>
        `<Version><Key>${key}</Key><VersionId>${entry.versionId}</VersionId><IsLatest>${String(entry.isLatest)}</IsLatest></Version>`,
    )
    .join('');
  const markerXml = deleteMarkers
    .map(
      (entry) =>
        `<DeleteMarker><Key>${key}</Key><VersionId>${entry.versionId}</VersionId><IsLatest>${String(entry.isLatest)}</IsLatest></DeleteMarker>`,
    )
    .join('');
  const truncated = pagination?.isTruncated ? 'true' : 'false';
  const nextKeys =
    pagination?.nextKeyMarker === undefined
      ? ''
      : `<NextKeyMarker>${pagination.nextKeyMarker}</NextKeyMarker>`;
  const nextVer =
    pagination?.nextVersionIdMarker === undefined
      ? ''
      : `<NextVersionIdMarker>${pagination.nextVersionIdMarker}</NextVersionIdMarker>`;
  return `<ListVersionsResult><IsTruncated>${truncated}</IsTruncated>${nextKeys}${nextVer}${versionXml}${markerXml}</ListVersionsResult>`;
}

function createMockAwsFetch(options: MockAwsOptions = {}) {
  const requests: RecordedRequest[] = [];
  const keys =
    options.keys ??
    new Map<string, Buffer>([
      [KMS_KEY_ID_V1, KEY_V1],
      [KMS_KEY_ID_V2, KEY_V2],
    ]);

  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const urlStr =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(urlStr);
    const method = init?.method ?? 'GET';
    const headers: Record<string, string> = {};
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
    }
    const bodyText =
      typeof init?.body === 'string'
        ? init.body
        : init?.body instanceof Uint8Array
          ? Buffer.from(init.body).toString('utf8')
          : '';
    requests.push({ url: urlStr, method, redirect: init?.redirect, headers, bodyText });

    const kmsTarget = headers['x-amz-target'];
    if (kmsTarget !== undefined) {
      const payload = JSON.parse(bodyText) as Record<string, unknown>;
      const override = await options.kmsOverride?.(kmsTarget, payload);
      if (override !== undefined) return override;

      const keyId = String(payload.KeyId ?? '');
      const key = keys.get(keyId);
      if (key === undefined) {
        return new Response(JSON.stringify({ __type: 'NotFoundException' }), {
          status: 400,
          headers: { 'x-amzn-errortype': 'NotFoundException' },
        });
      }
      const message = Buffer.from(String(payload.Message ?? ''), 'base64');
      const expectedMac = createHmac('sha256', key).update(message).digest();

      if (kmsTarget === 'TrentService.GenerateMac') {
        return new Response(
          JSON.stringify({
            KeyId: keyId,
            Mac: expectedMac.toString('base64'),
            MacAlgorithm: 'HMAC_SHA_256',
          }),
          { status: 200, headers: { 'content-type': 'application/x-amz-json-1.1' } },
        );
      }

      if (kmsTarget === 'TrentService.VerifyMac') {
        const providedMac = Buffer.from(String(payload.Mac ?? ''), 'base64');
        const valid =
          providedMac.byteLength === expectedMac.byteLength && providedMac.equals(expectedMac);
        if (!valid) {
          return new Response(
            JSON.stringify({ __type: 'com.amazonaws.kms#KMSInvalidMacException' }),
            {
              status: 400,
              headers: { 'x-amzn-errortype': 'KMSInvalidMacException' },
            },
          );
        }
        return new Response(
          JSON.stringify({
            KeyId: keyId,
            MacAlgorithm: 'HMAC_SHA_256',
            MacValid: true,
          }),
          { status: 200, headers: { 'content-type': 'application/x-amz-json-1.1' } },
        );
      }
      return new Response('unexpected target', { status: 400 });
    }

    const s3Override = await options.s3Override?.(url);
    if (s3Override !== undefined) return s3Override;

    if (url.searchParams.has('object-lock')) {
      const status = options.objectLockConfigStatus ?? 200;
      const xml =
        options.objectLockConfigXml ??
        '<ObjectLockConfiguration><ObjectLockEnabled>Enabled</ObjectLockEnabled></ObjectLockConfiguration>';
      return new Response(xml, { status, headers: { 'content-type': 'application/xml' } });
    }

    const versions: readonly MockStoredVersion[] =
      options.versions ??
      (options.policyRecord === null
        ? []
        : [
            {
              versionId: options.policyHeaders?.['x-amz-version-id'] ?? 'ver_00001',
              isLatest: true,
              record: options.policyRecord ?? makeSignedPolicyRecord(3),
              ...(options.policyHeaders === undefined ? {} : { headers: options.policyHeaders }),
              ...(options.policyStatus === undefined ? {} : { status: options.policyStatus }),
            },
          ]);

    if (url.searchParams.has('versions')) {
      const prefix = url.searchParams.get('prefix') ?? '';
      return new Response(
        buildListVersionsXml(
          prefix,
          versions.map((v) => ({ versionId: v.versionId, isLatest: v.isLatest })),
          options.deleteMarkers ?? [],
        ),
        { status: 200, headers: { 'content-type': 'application/xml' } },
      );
    }

    const requestedVersionId = url.searchParams.get('versionId');
    const match = versions.find((v) => v.versionId === requestedVersionId);
    if (match === undefined) {
      return new Response('not found', { status: 404 });
    }
    if (match.status !== undefined && match.status !== 200) {
      return new Response('error', { status: match.status });
    }
    return new Response(JSON.stringify(match.record), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        ...defaultPolicyHeaders(match.versionId, match.headers),
      },
    });
  });

  return { fetchImpl, requests };
}

function baseConfig(
  fetchImpl: typeof fetch,
  overrides: Partial<ManagedQuotaCustodyConfig> = {},
): ManagedQuotaCustodyConfig {
  return {
    region: 'us-east-1',
    credentials: {
      accessKeyId: ACCESS_KEY,
      secretAccessKey: SECRET_KEY,
      sessionToken: SESSION_TOKEN,
    },
    currentVersion: 2,
    keyVersions: [
      { version: 1, kmsKeyId: KMS_KEY_ID_V1, knownAnswerMacHex: KAT_V1 },
      { version: 2, kmsKeyId: KMS_KEY_ID_V2, knownAnswerMacHex: KAT_V2 },
    ],
    s3: {
      bucket: BUCKET,
      region: 'us-west-2',
      requiredObjectLockMode: 'COMPLIANCE',
    },
    now: () => FIXED_NOW,
    fetchImpl,
    ...overrides,
  };
}

function validEnv(): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'production',
    SPECTRO_QUOTA_CUSTODY_PROVIDER: 'aws-kms+object-lock-s3',
    SPECTRO_QUOTA_KMS_REGION: 'us-east-1',
    SPECTRO_QUOTA_KMS_CURRENT_VERSION: '2',
    SPECTRO_QUOTA_KMS_KEYS_JSON: JSON.stringify({
      1: { kmsKeyId: KMS_KEY_ID_V1, knownAnswerMacHex: KAT_V1 },
      2: { kmsKeyId: KMS_KEY_ID_V2, knownAnswerMacHex: KAT_V2 },
    }),
    SPECTRO_QUOTA_S3_BUCKET: BUCKET,
    SPECTRO_QUOTA_S3_REGION: 'us-west-2',
    SPECTRO_QUOTA_S3_OBJECT_LOCK_MODE: 'COMPLIANCE',
    SPECTRO_QUOTA_AWS_ACCESS_KEY_ID: ACCESS_KEY,
    SPECTRO_QUOTA_AWS_SECRET_ACCESS_KEY: SECRET_KEY,
    SPECTRO_QUOTA_AWS_SESSION_TOKEN: SESSION_TOKEN,
  };
}

describe('AwsManagedQuotaCustody', () => {
  it('signs KMS and S3 requests with SigV4 and redirect: error, rotates versions, verifies old digests, and hashes >4KiB inputs', async () => {
    const mock = createMockAwsFetch();
    const custody = createManagedQuotaCustody(baseConfig(mock.fetchImpl));
    expect(custody.target).toBe(QUOTA_CUSTODY_TARGETS.managed);
    expect(await custody.currentVersion()).toBe(2);
    expect(await custody.availableVersions()).toEqual([1, 2]);

    await custody.verifyStartup();

    const largeBytes = Buffer.alloc(1024 * 1024, 0x61);
    const macV2 = await custody.computeMac(2, largeBytes);
    const macV1 = computeKmsStyleMacHex(KEY_V1, largeBytes);

    expect(macV2).toMatch(/^[0-9a-f]{64}$/u);
    expect(macV2).not.toBe(macV1);
    await expect(custody.verifyMac(2, largeBytes, macV2)).resolves.toBe(true);
    await expect(custody.verifyMac(1, largeBytes, macV1)).resolves.toBe(true);
    await expect(custody.verifyMac(2, largeBytes, macV1)).resolves.toBe(false);
    await expect(custody.verifyMac(1, largeBytes, 'not-hex')).resolves.toBe(false);
    await expect(custody.computeMac(3, largeBytes)).rejects.toThrow(QuotaCustodyUnavailableError);

    expect(mock.requests.every((req) => req.redirect === 'error')).toBe(true);
    const kmsReq = mock.requests.find(
      (req) => req.headers['x-amz-target'] === 'TrentService.GenerateMac',
    );
    expect(kmsReq).toBeDefined();
    expect(kmsReq!.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAFAKEACCESSKEY12345\/20261228\/us-east-1\/kms\/aws4_request,/u,
    );
    expect(kmsReq!.headers['x-amz-date']).toBe('20261228T030000Z');
    expect(kmsReq!.headers['x-amz-security-token']).toBe(SESSION_TOKEN);
    const sentPayload = JSON.parse(kmsReq!.bodyText) as { Message: string };
    expect(Buffer.from(sentPayload.Message, 'base64').byteLength).toBeLessThan(100);

    const s3Req = mock.requests.find((req) => req.url.includes('object-lock='));
    expect(s3Req).toBeDefined();
    expect(s3Req!.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAFAKEACCESSKEY12345\/20261228\/us-west-2\/s3\/aws4_request,/u,
    );
    expect(s3Req!.url).toContain(`${BUCKET}.s3.us-west-2.amazonaws.com`);
  });

  it('fails closed when known-answer verification fails or immutable KMS key binding is violated (P2-7)', async () => {
    const mock = createMockAwsFetch();
    const badCustody = new AwsManagedQuotaCustody(
      baseConfig(mock.fetchImpl, {
        keyVersions: [
          { version: 1, kmsKeyId: KMS_KEY_ID_V1, knownAnswerMacHex: '0'.repeat(64) },
          { version: 2, kmsKeyId: KMS_KEY_ID_V2, knownAnswerMacHex: KAT_V2 },
        ],
      }),
    );

    await expect(badCustody.verifyKnownAnswers()).rejects.toThrow(/known-answer verification/u);
    await expect(badCustody.computeMac(1, Buffer.from('hello'))).rejects.toThrow(
      /known-answer verification/u,
    );
    await expect(badCustody.computeMac(2, Buffer.from('hello'))).resolves.toMatch(
      /^[0-9a-f]{64}$/u,
    );

    for (const aliasId of [
      'alias/spectro-quota-key',
      'arn:aws:kms:us-east-1:111122223333:alias/spectro-quota-key',
      'arn:aws:kms:eu-west-1:111122223333:key/11111111-1111-1111-1111-111111111111',
    ]) {
      expect(
        () =>
          new AwsManagedQuotaCustody(
            baseConfig(mock.fetchImpl, {
              currentVersion: 1,
              keyVersions: [{ version: 1, kmsKeyId: aliasId, knownAnswerMacHex: KAT_V1 }],
            }),
          ),
      ).toThrow(QuotaCustodyUnavailableError);
    }

    // Bare UUID and multi-region key IDs are accepted and verified against returned KeyId ARN.
    const uuidKeys = new Map<string, Buffer>([
      [BARE_KEY_UUID, KEY_V1],
      [MRK_KEY_ID, KEY_V2],
    ]);
    const uuidMock = createMockAwsFetch({
      keys: uuidKeys,
      kmsOverride: (target, payload) => {
        if (target === 'TrentService.VerifyMac' && payload.KeyId === BARE_KEY_UUID) {
          return new Response(
            JSON.stringify({
              KeyId: `arn:aws:kms:us-east-1:111122223333:key/${BARE_KEY_UUID}`,
              MacAlgorithm: 'HMAC_SHA_256',
              MacValid: true,
            }),
            { status: 200, headers: { 'content-type': 'application/x-amz-json-1.1' } },
          );
        }
        return undefined;
      },
    });
    const uuidCustody = new AwsManagedQuotaCustody(
      baseConfig(uuidMock.fetchImpl, {
        currentVersion: 2,
        keyVersions: [
          { version: 1, kmsKeyId: BARE_KEY_UUID, knownAnswerMacHex: KAT_V1 },
          { version: 2, kmsKeyId: MRK_KEY_ID, knownAnswerMacHex: KAT_V2 },
        ],
      }),
    );
    await expect(uuidCustody.verifyKnownAnswers()).resolves.toBeUndefined();

    // Mismatched returned KeyId fails closed.
    const mismatchMock = createMockAwsFetch({
      kmsOverride: (target) => {
        if (target === 'TrentService.GenerateMac') {
          return new Response(
            JSON.stringify({
              KeyId: KMS_KEY_ID_V1,
              Mac: Buffer.alloc(32, 1).toString('base64'),
              MacAlgorithm: 'HMAC_SHA_256',
            }),
            { status: 200, headers: { 'content-type': 'application/x-amz-json-1.1' } },
          );
        }
        return undefined;
      },
    });
    const mismatchCustody = new AwsManagedQuotaCustody(baseConfig(mismatchMock.fetchImpl));
    await expect(mismatchCustody.computeMac(2, Buffer.from('x'))).rejects.toThrow(
      /does not match the configured immutable key ARN/u,
    );
  });

  it('enforces cross-process/restart S3 Object Lock version monotonicity and delete-marker rejection (P1-5)', async () => {
    const checkpoint = 'c'.repeat(64);
    // Simulate a newer COMPLIANCE-locked version lowering revision from 5 -> 2.
    const versions: MockStoredVersion[] = [
      {
        versionId: 'ver_00001_high',
        isLatest: false,
        record: makeSignedPolicyRecord(5, {
          checkpointDigest: checkpoint,
          keyVersion: 1,
          key: KEY_V1,
        }),
      },
      {
        versionId: 'ver_00002_lower',
        isLatest: true,
        record: makeSignedPolicyRecord(2, { keyVersion: 2, key: KEY_V2 }),
      },
    ];
    const mock = createMockAwsFetch({ versions });

    // Two completely fresh custody instances (simulating two replicas / restart) both see floor 5.
    const instanceA = new AwsManagedQuotaCustody(baseConfig(mock.fetchImpl));
    const instanceB = new AwsManagedQuotaCustody(baseConfig(mock.fetchImpl));
    await expect(instanceA.readMinimumTrustedPolicyRevision(SCOPE)).resolves.toBe(5);
    await expect(instanceB.readMinimumTrustedPolicyRevision(SCOPE)).resolves.toBe(5);
    await expect(instanceB.readCheckpointDigest(SCOPE)).resolves.toBe(checkpoint);
    await expect(assertTrustedPolicyRevision(instanceB, SCOPE, 4)).rejects.toThrow(/below/u);
    await expect(instanceB.verifyPolicyRevision(SCOPE, 5)).resolves.toBe(5);

    // Mismatched versionId, malformed JSON, and invalid MAC on ANY historical
    // version must fail closed rather than being ignored (P2-5).
    const mismatchedHistMock = createMockAwsFetch({
      versions: [
        {
          versionId: 'ver_hist_tampered',
          isLatest: false,
          record: makeSignedPolicyRecord(2),
          headers: defaultPolicyHeaders('ver_DIFFERENT_ID'),
        },
        {
          versionId: 'ver_latest_ok',
          isLatest: true,
          record: makeSignedPolicyRecord(5),
        },
      ],
    });
    await expect(
      new AwsManagedQuotaCustody(
        baseConfig(mismatchedHistMock.fetchImpl),
      ).readMinimumTrustedPolicyRevision(SCOPE),
    ).rejects.toThrow(/did not match the requested version/u);

    const badMacHistMock = createMockAwsFetch({
      versions: [
        {
          versionId: 'ver_hist_bad_mac',
          isLatest: false,
          record: makeSignedPolicyRecord(2, { macOverride: 'f'.repeat(64) }),
          headers: defaultPolicyHeaders('ver_hist_bad_mac', {
            'x-amz-object-lock-retain-until-date': PAST_RETAIN,
          }),
        },
        {
          versionId: 'ver_latest_ok',
          isLatest: true,
          record: makeSignedPolicyRecord(5),
        },
      ],
    });
    await expect(
      new AwsManagedQuotaCustody(
        baseConfig(badMacHistMock.fetchImpl),
      ).readMinimumTrustedPolicyRevision(SCOPE),
    ).rejects.toThrow(/MAC verification/u);

    const badJsonHistMock = createMockAwsFetch({
      versions: [
        {
          versionId: 'ver_hist_bad_json',
          isLatest: false,
          record: makeSignedPolicyRecord(2),
        },
        {
          versionId: 'ver_latest_ok',
          isLatest: true,
          record: makeSignedPolicyRecord(5),
        },
      ],
      s3Override: (url) => {
        if (url.searchParams.get('versionId') === 'ver_hist_bad_json') {
          return new Response('{corrupt', {
            status: 200,
            headers: defaultPolicyHeaders('ver_hist_bad_json'),
          });
        }
        return undefined;
      },
    });
    await expect(
      new AwsManagedQuotaCustody(
        baseConfig(badJsonHistMock.fetchImpl),
      ).readMinimumTrustedPolicyRevision(SCOPE),
    ).rejects.toThrow(/not valid JSON/u);

    // An explicitly expired historical version with valid versionId + MAC and lower revision is skipped safely.
    const expiredLowerHistMock = createMockAwsFetch({
      versions: [
        {
          versionId: 'ver_hist_expired_low',
          isLatest: false,
          record: makeSignedPolicyRecord(2),
          headers: defaultPolicyHeaders('ver_hist_expired_low', {
            'x-amz-object-lock-retain-until-date': PAST_RETAIN,
          }),
        },
        {
          versionId: 'ver_latest_ok',
          isLatest: true,
          record: makeSignedPolicyRecord(5),
        },
      ],
    });
    await expect(
      new AwsManagedQuotaCustody(
        baseConfig(expiredLowerHistMock.fetchImpl),
      ).readMinimumTrustedPolicyRevision(SCOPE),
    ).resolves.toBe(5);

    // An explicitly expired historical version with valid MAC and HIGHER revision than the locked latest fails closed.
    const expiredHigherHistMock = createMockAwsFetch({
      versions: [
        {
          versionId: 'ver_hist_expired_high',
          isLatest: false,
          record: makeSignedPolicyRecord(8),
          headers: defaultPolicyHeaders('ver_hist_expired_high', {
            'x-amz-object-lock-retain-until-date': PAST_RETAIN,
          }),
        },
        {
          versionId: 'ver_latest_lower',
          isLatest: true,
          record: makeSignedPolicyRecord(5),
        },
      ],
    });
    await expect(
      new AwsManagedQuotaCustody(
        baseConfig(expiredHigherHistMock.fetchImpl),
      ).readMinimumTrustedPolicyRevision(SCOPE),
    ).rejects.toThrow(/exceeds active Object Lock protected floor/u);

    // Delete marker hiding latest version fails closed even when historical versions remain.
    const deletedMock = createMockAwsFetch({
      versions: [{ versionId: 'ver_00001', isLatest: false, record: makeSignedPolicyRecord(5) }],
      deleteMarkers: [{ versionId: 'del_00002', isLatest: true }],
    });
    const deletedCustody = new AwsManagedQuotaCustody(baseConfig(deletedMock.fetchImpl));
    await expect(deletedCustody.readMinimumTrustedPolicyRevision(SCOPE)).rejects.toThrow(
      /delete marker/u,
    );

    // Pagination beyond MAX_LIST_VERSION_PAGES fails closed.
    const paginatedMock = createMockAwsFetch({
      s3Override: (url) => {
        if (!url.searchParams.has('versions')) return undefined;
        const prefix = url.searchParams.get('prefix') ?? '';
        return new Response(
          buildListVersionsXml(prefix, [{ versionId: 'ver_p', isLatest: false }], [], {
            isTruncated: true,
            nextKeyMarker: prefix,
            nextVersionIdMarker: 'ver_p',
          }),
          { status: 200, headers: { 'content-type': 'application/xml' } },
        );
      },
    });
    const paginatedCustody = new AwsManagedQuotaCustody(baseConfig(paginatedMock.fetchImpl));
    await expect(paginatedCustody.readMinimumTrustedPolicyRevision(SCOPE)).rejects.toThrow(
      /pagination bound/u,
    );

    // Multi-page valid listing succeeds.
    let listCall = 0;
    const twoPageMock = createMockAwsFetch({
      versions,
      s3Override: (url) => {
        if (!url.searchParams.has('versions')) return undefined;
        const prefix = url.searchParams.get('prefix') ?? '';
        listCall += 1;
        if (listCall === 1) {
          return new Response(
            buildListVersionsXml(prefix, [{ versionId: 'ver_00001_high', isLatest: false }], [], {
              isTruncated: true,
              nextKeyMarker: prefix,
              nextVersionIdMarker: 'ver_00001_high',
            }),
            { status: 200, headers: { 'content-type': 'application/xml' } },
          );
        }
        return new Response(
          buildListVersionsXml(prefix, [{ versionId: 'ver_00002_lower', isLatest: true }], [], {
            isTruncated: false,
          }),
          { status: 200, headers: { 'content-type': 'application/xml' } },
        );
      },
    });
    const twoPageCustody = new AwsManagedQuotaCustody(baseConfig(twoPageMock.fetchImpl));
    await expect(twoPageCustody.readMinimumTrustedPolicyRevision(SCOPE)).resolves.toBe(5);
  });

  it('enforces bucket Object Lock, version ID, retention mode, expiry, legal hold, scope match, and KMS MAC', async () => {
    const checkpoint = 'c'.repeat(64);
    const legalHoldMock = createMockAwsFetch({
      policyRecord: makeSignedPolicyRecord(4, { checkpointDigest: checkpoint }),
      policyHeaders: {
        'x-amz-version-id': 'ver_legal',
        'x-amz-object-lock-mode': '',
        'x-amz-object-lock-retain-until-date': '',
        'x-amz-object-lock-legal-hold': 'ON',
      },
    });
    const legalHoldCustody = new AwsManagedQuotaCustody(baseConfig(legalHoldMock.fetchImpl));
    await expect(legalHoldCustody.readMinimumTrustedPolicyRevision(SCOPE)).resolves.toBe(4);
    await expect(legalHoldCustody.readCheckpointDigest(SCOPE)).resolves.toBe(checkpoint);

    const disabledBucket = createMockAwsFetch({
      objectLockConfigXml: '<ObjectLockConfiguration></ObjectLockConfiguration>',
    });
    await expect(
      new AwsManagedQuotaCustody(baseConfig(disabledBucket.fetchImpl)).verifyStartup(),
    ).rejects.toThrow(/does not have Object Lock enabled/u);

    for (const opts of [
      { policyHeaders: { 'x-amz-version-id': '' } },
      { policyHeaders: { 'x-amz-object-lock-mode': 'GOVERNANCE' } },
      { policyHeaders: { 'x-amz-object-lock-retain-until-date': PAST_RETAIN } },
      {
        policyHeaders: {
          'x-amz-object-lock-mode': '',
          'x-amz-object-lock-retain-until-date': '',
          'x-amz-object-lock-legal-hold': 'OFF',
        },
      },
      { policyRecord: makeSignedPolicyRecord(4, { projectId: 'prj_other' }) },
      { policyRecord: makeSignedPolicyRecord(4, { macOverride: 'f'.repeat(64) }) },
      { policyRecord: null },
    ]) {
      const mock = createMockAwsFetch(opts);
      const custody = new AwsManagedQuotaCustody(baseConfig(mock.fetchImpl));
      // oxlint-disable-next-line no-await-in-loop -- test each fail-closed case sequentially.
      await expect(custody.readMinimumTrustedPolicyRevision(SCOPE)).rejects.toThrow(
        QuotaCustodyUnavailableError,
      );
    }
  });

  it('aborts oversized streamed responses without Content-Length and sanitizes stream errors (P2-6)', async () => {
    let canceled = false;
    const oversizedMock = createMockAwsFetch({
      kmsOverride: (target) => {
        if (target === 'TrentService.VerifyMac') {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(10_000));
              controller.enqueue(new Uint8Array(10_000));
            },
            cancel() {
              canceled = true;
            },
          });
          return new Response(stream, { status: 200 });
        }
        return undefined;
      },
    });
    const oversizedCustody = new AwsManagedQuotaCustody(baseConfig(oversizedMock.fetchImpl));
    await expect(oversizedCustody.verifyKnownAnswers()).rejects.toThrow(
      /exceeded the maximum size/u,
    );
    expect(canceled).toBe(true);

    const abortedStreamMock = createMockAwsFetch({
      kmsOverride: (target) => {
        if (target === 'TrentService.VerifyMac') {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.error(new Error(`stream boom ${SECRET_KEY}`));
            },
          });
          return new Response(stream, { status: 200 });
        }
        return undefined;
      },
    });
    const abortedCustody = new AwsManagedQuotaCustody(baseConfig(abortedStreamMock.fetchImpl));
    await abortedCustody.verifyKnownAnswers().then(
      () => expect.unreachable('expected aborted stream to fail'),
      (error: unknown) => {
        expect(error).toBeInstanceOf(QuotaCustodyUnavailableError);
        const message = error instanceof Error ? error.message : String(error);
        expect(message).not.toContain(SECRET_KEY);
      },
    );
  });

  it('enforces bounded KMS concurrency and sheds excess queue under load (P2-9)', async () => {
    let inFlight = 0;
    let maxObserved = 0;
    const slowMock = createMockAwsFetch({
      kmsOverride: async (target, payload) => {
        if (target === 'TrentService.GenerateMac') {
          inFlight += 1;
          maxObserved = Math.max(maxObserved, inFlight);
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 25);
          });
          inFlight -= 1;
          const key = payload.KeyId === KMS_KEY_ID_V1 ? KEY_V1 : KEY_V2;
          const message = Buffer.from(String(payload.Message ?? ''), 'base64');
          const mac = createHmac('sha256', key).update(message).digest('base64');
          return new Response(
            JSON.stringify({ KeyId: payload.KeyId, Mac: mac, MacAlgorithm: 'HMAC_SHA_256' }),
            { status: 200, headers: { 'content-type': 'application/x-amz-json-1.1' } },
          );
        }
        return undefined;
      },
    });
    const boundedCustody = new AwsManagedQuotaCustody(
      baseConfig(slowMock.fetchImpl, {
        maxConcurrentKmsCalls: 2,
        maxQueuedKmsCalls: 1,
      }),
    );
    await boundedCustody.verifyKnownAnswers();

    const outcomes = await Promise.allSettled(
      Array.from({ length: 6 }, (_u, idx) =>
        boundedCustody.computeMac(2, Buffer.from(`item-${String(idx)}`)),
      ),
    );
    expect(maxObserved).toBeLessThanOrEqual(2);
    expect(outcomes.some((o) => o.status === 'rejected')).toBe(true);
    expect(outcomes.some((o) => o.status === 'fulfilled')).toBe(true);
  });

  it('holds the KMS semaphore permit until streamed response bodies complete or error (P2-6)', async () => {
    let activeBodyStreams = 0;
    let maxConcurrentStreams = 0;
    let generateCalls = 0;
    const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
    const payloads: Record<string, unknown>[] = [];
    let releaseWaiters: (() => void) | undefined;
    const twoStarted = new Promise<void>((resolve) => {
      releaseWaiters = resolve;
    });

    const streamMock = createMockAwsFetch({
      kmsOverride: (target, payload) => {
        if (target === 'TrentService.GenerateMac') {
          generateCalls += 1;
          activeBodyStreams += 1;
          maxConcurrentStreams = Math.max(maxConcurrentStreams, activeBodyStreams);
          payloads.push(payload);
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controllers.push(controller);
              if (generateCalls === 2) {
                releaseWaiters?.();
              }
            },
            cancel() {
              activeBodyStreams = Math.max(0, activeBodyStreams - 1);
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { 'content-type': 'application/x-amz-json-1.1' },
          });
        }
        return undefined;
      },
    });
    const streamCustody = new AwsManagedQuotaCustody(
      baseConfig(streamMock.fetchImpl, {
        maxConcurrentKmsCalls: 2,
        maxQueuedKmsCalls: 4,
      }),
    );
    await streamCustody.verifyKnownAnswers();

    const p1 = streamCustody.computeMac(2, Buffer.from('one'));
    const p2 = streamCustody.computeMac(2, Buffer.from('two'));
    await twoStarted;
    const p3 = streamCustody.computeMac(2, Buffer.from('three'));

    // Give microtasks a turn: headers for #1 and #2 already returned, but bodies
    // are still open, so #3 MUST NOT have started fetching yet.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 25);
    });
    expect(generateCalls).toBe(2);
    expect(maxConcurrentStreams).toBe(2);

    // Error body #1 cleanly and verify permit releases so #3 starts and completes.
    controllers[0]!.error(new Error('stream interrupted'));
    activeBodyStreams -= 1;
    await expect(p1).rejects.toThrow(QuotaCustodyUnavailableError);

    const flushController = (idx: number) => {
      const payload = payloads[idx]!;
      const message = Buffer.from(String(payload.Message ?? ''), 'base64');
      const mac = createHmac('sha256', KEY_V2).update(message).digest('base64');
      controllers[idx]!.enqueue(
        new TextEncoder().encode(
          JSON.stringify({ KeyId: payload.KeyId, Mac: mac, MacAlgorithm: 'HMAC_SHA_256' }),
        ),
      );
      controllers[idx]!.close();
      activeBodyStreams -= 1;
    };

    await new Promise<void>((resolve) => {
      setTimeout(resolve, 25);
    });
    expect(generateCalls).toBe(3);
    flushController(1);
    flushController(2);
    await expect(p2).resolves.toMatch(/^[0-9a-f]{64}$/u);
    await expect(p3).resolves.toMatch(/^[0-9a-f]{64}$/u);
    expect(maxConcurrentStreams).toBe(2);
  });

  it('fails closed on KMS/S3 outages, redirects, and untrusted endpoints without leaking credentials (P2-8)', async () => {
    const assertRedacted = (error: unknown) => {
      expect(error).toBeInstanceOf(QuotaCustodyUnavailableError);
      const message = error instanceof Error ? error.message : String(error);
      expect(message).not.toContain(ACCESS_KEY);
      expect(message).not.toContain(SECRET_KEY);
      expect(message).not.toContain(SESSION_TOKEN);
      expect(message).not.toContain('AWS4-HMAC-SHA256');
    };

    const kmsOutageFetch = vi.fn<typeof fetch>(async () => {
      throw new Error(`network fail ${SECRET_KEY} ${ACCESS_KEY}`);
    });
    const kmsCustody = new AwsManagedQuotaCustody(baseConfig(kmsOutageFetch));
    await kmsCustody
      .verifyMac(1, Buffer.from('x'), 'a'.repeat(64))
      .then(() => expect.unreachable('expected KMS outage to throw'), assertRedacted);

    const redirectFetch = vi.fn<typeof fetch>(async (_input, init) => {
      expect(init?.redirect).toBe('error');
      throw new TypeError('redirect mode is set to error');
    });
    const redirectCustody = new AwsManagedQuotaCustody(baseConfig(redirectFetch));
    await redirectCustody
      .verifyObjectLockBucket()
      .then(() => expect.unreachable('expected redirect failure to throw'), assertRedacted);

    const s3OutageMock = createMockAwsFetch({
      s3Override: () => {
        throw new Error(`s3 fail ${SESSION_TOKEN}`);
      },
    });
    const s3Custody = new AwsManagedQuotaCustody(baseConfig(s3OutageMock.fetchImpl));
    await s3Custody
      .readMinimumTrustedPolicyRevision(SCOPE)
      .then(() => expect.unreachable('expected S3 outage to throw'), assertRedacted);

    // Non-AWS hostnames are rejected by default even over HTTPS.
    for (const badKmsEndpoint of [
      'https://evil.example',
      'https://kms.us-east-1.amazonaws.com.evil.com',
      'http://kms.us-east-1.amazonaws.com',
    ]) {
      expect(
        () =>
          new AwsManagedQuotaCustody(
            baseConfig(s3OutageMock.fetchImpl, { kmsEndpoint: badKmsEndpoint }),
          ),
      ).toThrow(/trusted AWS endpoint|HTTPS/u);
    }

    // Valid FIPS and VPCE AWS endpoints are accepted.
    expect(
      () =>
        new AwsManagedQuotaCustody(
          baseConfig(s3OutageMock.fetchImpl, {
            kmsEndpoint: 'https://kms-fips.us-east-1.amazonaws.com',
            s3: {
              bucket: BUCKET,
              region: 'us-west-2',
              endpoint: 'https://bucket.vpce-01234.s3.us-west-2.vpce.amazonaws.com',
            },
          }),
        ),
    ).not.toThrow();
  });
});

describe('resolveManagedQuotaCustodyConfigFromEnv and createManagedQuotaCustodyFromEnv', () => {
  it('parses valid production configuration and rejects missing, local-test, alias, or insecure overrides', () => {
    expect(() => createManagedQuotaCustody()).toThrow(/AWS KMS \+ Object Lock S3/u);
    expect(() => createManagedQuotaCustodyFromEnv({})).toThrow(QuotaCustodyUnavailableError);

    const parsed = resolveManagedQuotaCustodyConfigFromEnv(validEnv());
    expect(parsed.region).toBe('us-east-1');
    expect(parsed.currentVersion).toBe(2);
    expect(parsed.keyVersions).toHaveLength(2);
    expect(parsed.s3.requiredObjectLockMode).toBe('COMPLIANCE');
    expect(parsed.maxConcurrentKmsCalls).toBe(16);
    expect(parsed.maxQueuedKmsCalls).toBe(128);

    for (const badEnv of [
      { ...validEnv(), SPECTRO_QUOTA_CUSTODY_PROVIDER: 'local-test' },
      { ...validEnv(), SPECTRO_QUOTA_CUSTODY_PROVIDER: 'vault' },
      { ...validEnv(), SPECTRO_QUOTA_KMS_REGION: 'bad-region' },
      { ...validEnv(), SPECTRO_QUOTA_KMS_CURRENT_VERSION: '3' },
      { ...validEnv(), SPECTRO_QUOTA_KMS_KEYS_JSON: '{bad json' },
      {
        ...validEnv(),
        SPECTRO_QUOTA_KMS_KEYS_JSON: JSON.stringify({
          1: { kmsKeyId: 'alias/mutable', knownAnswerMacHex: KAT_V1 },
          2: { kmsKeyId: KMS_KEY_ID_V2, knownAnswerMacHex: KAT_V2 },
        }),
      },
      { ...validEnv(), SPECTRO_QUOTA_ALLOW_CUSTOM_ENDPOINTS: 'true' },
      { ...validEnv(), SPECTRO_QUOTA_KMS_ENDPOINT: 'https://evil.example' },
      { ...validEnv(), SPECTRO_QUOTA_S3_ENDPOINT: 'https://s3.us-east-1.amazonaws.com.evil.com' },
      { ...validEnv(), SPECTRO_QUOTA_S3_BUCKET: 'UPPERCASE_BUCKET' },
      { ...validEnv(), SPECTRO_QUOTA_S3_PREFIX: '../escape' },
      { ...validEnv(), SPECTRO_QUOTA_S3_OBJECT_LOCK_MODE: 'GOVERNANCE' },
      { ...validEnv(), SPECTRO_QUOTA_S3_FORCE_PATH_STYLE: 'maybe' },
      { ...validEnv(), SPECTRO_QUOTA_AWS_SECRET_ACCESS_KEY: '' },
      { ...validEnv(), SPECTRO_QUOTA_CUSTODY_TIMEOUT_MS: '100' },
      { ...validEnv(), SPECTRO_QUOTA_KMS_MAX_CONCURRENCY: '0' },
    ]) {
      expect(() => resolveManagedQuotaCustodyConfigFromEnv(badEnv)).toThrow(
        QuotaCustodyUnavailableError,
      );
    }

    const devCustom = resolveManagedQuotaCustodyConfigFromEnv({
      ...validEnv(),
      NODE_ENV: 'development',
      SPECTRO_QUOTA_ALLOW_CUSTOM_ENDPOINTS: 'true',
      SPECTRO_QUOTA_KMS_ENDPOINT: 'http://127.0.0.1:4566',
      SPECTRO_QUOTA_S3_ENDPOINT: 'http://127.0.0.1:9000',
    });
    expect(devCustom.allowCustomEndpoint).toBe(true);
    expect(devCustom.kmsEndpoint).toBe('http://127.0.0.1:4566/');
  });
});
