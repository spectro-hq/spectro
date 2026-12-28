import { describe, expect, it } from 'vitest';

import {
  ingestApiKeyFrom,
  ingestWriteKeyDatabaseUrlFrom,
  resolveIngestQuotaAdmissionConfig,
} from './config.js';

const KEY_V1_MAC = 'a'.repeat(64);
const WRITE_KEY_URL = 'postgres://spectro_ingest:write_key_secret@db.internal:5432/spectro';
const RESERVER_URL = 'postgres://spectro_ingest_quota:reserver_secret@db.internal:5432/spectro';
const API_URL = 'postgres://spectro_api:api_secret@db.internal:5432/spectro';

function validQuotaEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'production',
    SPECTRO_QUOTA_ADMISSION_MODE: 'enabled',
    SPECTRO_INGEST_KEY_POSTGRES_URL: WRITE_KEY_URL,
    SPECTRO_QUOTA_RESERVER_POSTGRES_URL: RESERVER_URL,
    SPECTRO_POSTGRES_URL: API_URL,
    SPECTRO_QUOTA_CUSTODY_PROVIDER: 'aws-kms+object-lock-s3',
    SPECTRO_QUOTA_KMS_REGION: 'us-east-1',
    SPECTRO_QUOTA_KMS_CURRENT_VERSION: '1',
    SPECTRO_QUOTA_KMS_KEYS_JSON: JSON.stringify({
      1: {
        kmsKeyId: 'arn:aws:kms:us-east-1:111122223333:key/11111111-1111-1111-1111-111111111111',
        knownAnswerMacHex: KEY_V1_MAC,
      },
    }),
    SPECTRO_QUOTA_S3_BUCKET: 'spectro-quota-custody-prod',
    SPECTRO_QUOTA_AWS_ACCESS_KEY_ID: 'AKIAFAKEACCESSKEY',
    SPECTRO_QUOTA_AWS_SECRET_ACCESS_KEY: 'FAKE_SECRET_KEY_VALUE',
    ...overrides,
  };
}

describe('ingestApiKeyFrom', () => {
  it('uses the configured API key', () => {
    expect(
      ingestApiKeyFrom({
        NODE_ENV: 'production',
        SPECTRO_INGEST_API_KEY: 'sp_configured',
      }),
    ).toBe('sp_configured');
  });

  it('uses the local development key outside production', () => {
    expect(ingestApiKeyFrom({ NODE_ENV: 'development' })).toBe('sp_local_dev');
  });

  it('requires a configured API key in production', () => {
    expect(() => ingestApiKeyFrom({ NODE_ENV: 'production' })).toThrow(
      'SPECTRO_INGEST_API_KEY is required in production.',
    );
  });
});

describe('ingestWriteKeyDatabaseUrlFrom', () => {
  it('requires write-key DB URL in production and allows omission locally', () => {
    expect(ingestWriteKeyDatabaseUrlFrom({ NODE_ENV: 'development' })).toBeUndefined();
    expect(() => ingestWriteKeyDatabaseUrlFrom({ NODE_ENV: 'production' })).toThrow(
      /SPECTRO_INGEST_KEY_POSTGRES_URL/,
    );
    expect(
      ingestWriteKeyDatabaseUrlFrom({
        NODE_ENV: 'production',
        SPECTRO_INGEST_KEY_POSTGRES_URL: WRITE_KEY_URL,
      }),
    ).toBe(WRITE_KEY_URL);
  });
});

describe('resolveIngestQuotaAdmissionConfig', () => {
  it('defaults strictly to off without inspecting DB or custody settings', () => {
    expect(resolveIngestQuotaAdmissionConfig({})).toEqual({ enabled: false });
    expect(resolveIngestQuotaAdmissionConfig({ SPECTRO_QUOTA_ADMISSION_MODE: 'off' })).toEqual({
      enabled: false,
    });
    expect(() =>
      resolveIngestQuotaAdmissionConfig({ SPECTRO_QUOTA_ADMISSION_MODE: 'shadow' }),
    ).toThrow(/off or enabled/);
    expect(() =>
      resolveIngestQuotaAdmissionConfig({ SPECTRO_QUOTA_ADMISSION_MODE: 'enforce' }),
    ).toThrow(/off or enabled/);
  });

  it('fails closed on missing URLs, shared credentials, forbidden roles, local-test custody, or invalid timings', () => {
    expect(() =>
      resolveIngestQuotaAdmissionConfig(validQuotaEnv({ SPECTRO_INGEST_KEY_POSTGRES_URL: '' })),
    ).toThrow(/SPECTRO_INGEST_KEY_POSTGRES_URL/);
    expect(() =>
      resolveIngestQuotaAdmissionConfig(validQuotaEnv({ SPECTRO_QUOTA_RESERVER_POSTGRES_URL: '' })),
    ).toThrow(/SPECTRO_QUOTA_RESERVER_POSTGRES_URL/);

    // Never leak passwords or URLs on credential separation failures.
    for (const badEnv of [
      validQuotaEnv({ SPECTRO_QUOTA_RESERVER_POSTGRES_URL: WRITE_KEY_URL }),
      validQuotaEnv({
        SPECTRO_QUOTA_RESERVER_POSTGRES_URL:
          'postgres://spectro_ingest:other_pw@db2.internal:5432/spectro',
      }),
      validQuotaEnv({ SPECTRO_QUOTA_RESERVER_POSTGRES_URL: API_URL }),
      validQuotaEnv({
        SPECTRO_QUOTA_RESERVER_POSTGRES_URL:
          'postgres://spectro_quota_owner:owner_pw@db.internal:5432/spectro',
      }),
      validQuotaEnv({
        SPECTRO_QUOTA_RESERVER_POSTGRES_URL: 'postgres://db.internal:5432/spectro',
      }),
      validQuotaEnv({
        SPECTRO_EVENT_ADMISSION_POSTGRES_URL: RESERVER_URL,
      }),
      validQuotaEnv({
        SPECTRO_QUOTA_RESERVER_POSTGRES_URL:
          'postgres://spectro_admin:admin_pw@db.internal:5432/spectro',
      }),
      validQuotaEnv({ SPECTRO_QUOTA_CUSTODY_PROVIDER: 'local-test' }),
      validQuotaEnv({ SPECTRO_QUOTA_AWS_SECRET_ACCESS_KEY: '' }),
      validQuotaEnv({ SPECTRO_QUOTA_LEASE_MS: '1000', SPECTRO_QUOTA_PUBLISH_TIMEOUT_MS: '1000' }),
      validQuotaEnv({
        SPECTRO_QUOTA_LEASE_MS: '5000',
        SPECTRO_QUOTA_PUBLISH_TIMEOUT_MS: '4000',
        SPECTRO_QUOTA_LEASE_SAFETY_MARGIN_MS: '1000',
      }),
    ]) {
      expect(() => resolveIngestQuotaAdmissionConfig(badEnv)).toThrow(
        /distinct|dedicated|explicit|aws-kms|SECRET_ACCESS_KEY|strictly shorter/u,
      );
      expect(() => resolveIngestQuotaAdmissionConfig(badEnv)).toThrow(
        expect.objectContaining({
          message: expect.not.stringMatching(
            /reserver_secret|write_key_secret|api_secret|FAKE_SECRET_KEY_VALUE/u,
          ),
        }),
      );
    }
  });

  it('returns validated enabled config with defaults when all requirements are met', () => {
    const config = resolveIngestQuotaAdmissionConfig(validQuotaEnv());
    expect(config.enabled).toBe(true);
    if (!config.enabled) throw new Error('expected enabled config');
    expect(config.reserverPostgresUrl).toBe(RESERVER_URL);
    expect(config.leaseMs).toBe(60_000);
    expect(config.publishTimeoutMs).toBe(15_000);
    expect(config.leaseSafetyMarginMs).toBe(1_000);
    expect(config.custodyConfig.currentVersion).toBe(1);
    expect(config.custodyConfig.s3.bucket).toBe('spectro-quota-custody-prod');
  });
});
