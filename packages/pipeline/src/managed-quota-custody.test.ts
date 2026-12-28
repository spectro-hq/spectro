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
  readonly headers: Record<string, string>;
  readonly bodyText: string;
}

interface MockAwsOptions {
  readonly keys?: ReadonlyMap<string, Buffer>;
  readonly objectLockConfigXml?: string;
  readonly objectLockConfigStatus?: number;
  readonly policyRecord?: Record<string, unknown> | null;
  readonly policyHeaders?: Record<string, string>;
  readonly policyStatus?: number;
  readonly kmsOverride?: (
    target: string,
    payload: Record<string, unknown>,
  ) => Response | Promise<Response> | undefined;
  readonly s3Override?: (url: URL) => Response | Promise<Response> | undefined;
}

function defaultPolicyHeaders(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    'x-amz-version-id': 'ver_00001',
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
    requests.push({ url: urlStr, method, headers, bodyText });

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

    if (options.policyStatus !== undefined && options.policyStatus !== 200) {
      return new Response('error', { status: options.policyStatus });
    }
    if (options.policyRecord === null) {
      return new Response('not found', { status: 404 });
    }
    const record = options.policyRecord ?? makeSignedPolicyRecord(3);
    return new Response(JSON.stringify(record), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        ...defaultPolicyHeaders(options.policyHeaders),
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
  it('signs KMS and S3 requests with SigV4, rotates versions, verifies old digests, and hashes >4KiB inputs', async () => {
    const mock = createMockAwsFetch();
    const custody = createManagedQuotaCustody(baseConfig(mock.fetchImpl));
    expect(custody.target).toBe(QUOTA_CUSTODY_TARGETS.managed);
    expect(await custody.currentVersion()).toBe(2);
    expect(await custody.availableVersions()).toEqual([1, 2]);

    await custody.verifyStartup();

    // 1 MiB input exceeds AWS KMS 4,096-byte raw message limit; prepareKmsMacMessage compresses it to 59 bytes.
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

  it('fails closed when known-answer verification fails for any configured version', async () => {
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
    // Version 2 still has a valid KAT and remains independently verifiable.
    await expect(badCustody.computeMac(2, Buffer.from('hello'))).resolves.toMatch(
      /^[0-9a-f]{64}$/u,
    );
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

    const historicalSignedMock = createMockAwsFetch({
      policyRecord: makeSignedPolicyRecord(4, {
        checkpointDigest: checkpoint,
        keyVersion: 1,
        key: KEY_V1,
      }),
    });
    const historicalSignedCustody = new AwsManagedQuotaCustody(
      baseConfig(historicalSignedMock.fetchImpl),
    );
    await expect(historicalSignedCustody.currentVersion()).resolves.toBe(2);
    await expect(historicalSignedCustody.readMinimumTrustedPolicyRevision(SCOPE)).resolves.toBe(4);
    await expect(historicalSignedCustody.readCheckpointDigest(SCOPE)).resolves.toBe(checkpoint);

    const disabledBucket = createMockAwsFetch({
      objectLockConfigXml: '<ObjectLockConfiguration></ObjectLockConfiguration>',
    });
    await expect(
      new AwsManagedQuotaCustody(baseConfig(disabledBucket.fetchImpl)).verifyStartup(),
    ).rejects.toThrow(/does not have Object Lock enabled/u);

    const missingBucket = createMockAwsFetch({ objectLockConfigStatus: 404 });
    await expect(
      new AwsManagedQuotaCustody(baseConfig(missingBucket.fetchImpl)).verifyObjectLockBucket(),
    ).rejects.toThrow(QuotaCustodyUnavailableError);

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

  it('enforces monotonic policy-revision floors and rejects stale or vanished floors', async () => {
    let currentRecord: Record<string, unknown> | null = makeSignedPolicyRecord(3);
    const mock = createMockAwsFetch({
      s3Override: (url) => {
        if (url.searchParams.has('object-lock')) return undefined;
        if (currentRecord === null) return new Response('gone', { status: 404 });
        return new Response(JSON.stringify(currentRecord), {
          status: 200,
          headers: defaultPolicyHeaders(),
        });
      },
    });
    const custody = new AwsManagedQuotaCustody(
      baseConfig(mock.fetchImpl, {
        s3: {
          bucket: BUCKET,
          region: 'us-west-2',
          allowMissingFloorForUnprovisionedScope: true,
        },
      }),
    );

    await expect(custody.readMinimumTrustedPolicyRevision(SCOPE)).resolves.toBe(3);
    await expect(assertTrustedPolicyRevision(custody, SCOPE, 2)).rejects.toThrow(/below/u);
    await expect(custody.verifyPolicyRevision(SCOPE, 3)).resolves.toBe(3);

    currentRecord = makeSignedPolicyRecord(5);
    await expect(custody.readMinimumTrustedPolicyRevision(SCOPE)).resolves.toBe(5);

    currentRecord = makeSignedPolicyRecord(4);
    await expect(custody.readMinimumTrustedPolicyRevision(SCOPE)).rejects.toThrow(/regressed/u);

    currentRecord = null;
    await expect(custody.readMinimumTrustedPolicyRevision(SCOPE)).rejects.toThrow(/missing/u);
  });

  it('fails closed on KMS and S3 outages without leaking AWS credentials or returning false on verifyMac outage', async () => {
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

    let firstVerify = true;
    const partialOutageMock = createMockAwsFetch({
      kmsOverride: (target) => {
        if (target === 'TrentService.VerifyMac') {
          if (firstVerify) {
            firstVerify = false;
            return undefined;
          }
          return new Response('unavailable', { status: 503 });
        }
        return undefined;
      },
    });
    const partialCustody = new AwsManagedQuotaCustody(baseConfig(partialOutageMock.fetchImpl));
    await partialCustody
      .verifyMac(1, Buffer.from('x'), 'a'.repeat(64))
      .then(
        () => expect.unreachable('expected 503 VerifyMac to throw instead of returning false'),
        assertRedacted,
      );

    const s3OutageMock = createMockAwsFetch({
      s3Override: () => {
        throw new Error(`s3 fail ${SESSION_TOKEN}`);
      },
    });
    const s3Custody = new AwsManagedQuotaCustody(baseConfig(s3OutageMock.fetchImpl));
    await s3Custody
      .readMinimumTrustedPolicyRevision(SCOPE)
      .then(() => expect.unreachable('expected S3 outage to throw'), assertRedacted);
  });
});

describe('resolveManagedQuotaCustodyConfigFromEnv and createManagedQuotaCustodyFromEnv', () => {
  it('parses valid production configuration and rejects missing, local-test, or insecure overrides', () => {
    expect(() => createManagedQuotaCustody()).toThrow(/AWS KMS \+ Object Lock S3/u);
    expect(() => createManagedQuotaCustodyFromEnv({})).toThrow(QuotaCustodyUnavailableError);

    const parsed = resolveManagedQuotaCustodyConfigFromEnv(validEnv());
    expect(parsed.region).toBe('us-east-1');
    expect(parsed.currentVersion).toBe(2);
    expect(parsed.keyVersions).toHaveLength(2);
    expect(parsed.s3.requiredObjectLockMode).toBe('COMPLIANCE');

    for (const badEnv of [
      { ...validEnv(), SPECTRO_QUOTA_CUSTODY_PROVIDER: 'local-test' },
      { ...validEnv(), SPECTRO_QUOTA_CUSTODY_PROVIDER: 'vault' },
      { ...validEnv(), SPECTRO_QUOTA_KMS_REGION: 'bad-region' },
      { ...validEnv(), SPECTRO_QUOTA_KMS_CURRENT_VERSION: '3' },
      { ...validEnv(), SPECTRO_QUOTA_KMS_KEYS_JSON: '{bad json' },
      { ...validEnv(), SPECTRO_QUOTA_KMS_ENDPOINT: 'http://kms.internal:4566' },
      { ...validEnv(), SPECTRO_QUOTA_S3_ENDPOINT: 'http://s3.internal:9000' },
      { ...validEnv(), SPECTRO_QUOTA_S3_BUCKET: 'UPPERCASE_BUCKET' },
      { ...validEnv(), SPECTRO_QUOTA_S3_PREFIX: '../escape' },
      { ...validEnv(), SPECTRO_QUOTA_S3_OBJECT_LOCK_MODE: 'GOVERNANCE' },
      { ...validEnv(), SPECTRO_QUOTA_S3_FORCE_PATH_STYLE: 'maybe' },
      { ...validEnv(), SPECTRO_QUOTA_AWS_SECRET_ACCESS_KEY: '' },
      { ...validEnv(), SPECTRO_QUOTA_CUSTODY_TIMEOUT_MS: '100' },
    ]) {
      expect(() => resolveManagedQuotaCustodyConfigFromEnv(badEnv)).toThrow(
        QuotaCustodyUnavailableError,
      );
    }
  });
});
