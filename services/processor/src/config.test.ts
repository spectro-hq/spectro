import { describe, expect, it } from 'vitest';

import {
  resolveProcessorAlertingConfig,
  resolveProcessorEventAdmissionConfig,
  resolveProcessorRetentionConfig,
  resolveProcessorSymbolicationConfig,
} from './config.js';

describe('resolveProcessorSymbolicationConfig', () => {
  it('fails closed when PostgreSQL URL or artifact blob store configuration is missing', () => {
    expect(() => resolveProcessorSymbolicationConfig({})).toThrow(/SPECTRO_POSTGRES_URL/);
    expect(() =>
      resolveProcessorSymbolicationConfig({
        SPECTRO_POSTGRES_URL: 'postgres://spectro:pw@localhost:5432/spectro',
      }),
    ).toThrow(/SPECTRO_ARTIFACTS_DIR/);
    expect(() =>
      resolveProcessorSymbolicationConfig({
        SPECTRO_POSTGRES_URL: 'postgres://spectro:pw@localhost:5432/spectro',
        SPECTRO_ARTIFACTS_S3_ENDPOINT: 'https://s3.example.test',
        SPECTRO_ARTIFACTS_S3_BUCKET: 'spectro-maps',
      }),
    ).toThrow(/SPECTRO_ARTIFACTS_S3_ACCESS_KEY_ID/);
  });

  it('rejects unknown mode values', () => {
    expect(() =>
      resolveProcessorSymbolicationConfig({
        SPECTRO_SYMBOLICATION_MODE: 'optional',
      }),
    ).toThrow(/enabled or disabled/);
  });

  it('allows explicit rollback mode without database or blob configuration', () => {
    expect(resolveProcessorSymbolicationConfig({ SPECTRO_SYMBOLICATION_MODE: 'disabled' })).toEqual(
      { enabled: false },
    );
  });

  it('returns enabled config when both PostgreSQL URL and local artifact dir are set', () => {
    const config = resolveProcessorSymbolicationConfig({
      SPECTRO_POSTGRES_URL: 'postgres://spectro:pw@localhost:5432/spectro',
      SPECTRO_ARTIFACTS_DIR: '/var/lib/spectro/artifacts',
    });
    expect(config.enabled).toBe(true);
  });
});

describe('resolveProcessorAlertingConfig', () => {
  it('supports independent projection and delivery rollback switches', () => {
    expect(
      resolveProcessorAlertingConfig({ SPECTRO_REGRESSION_PROJECTION_MODE: 'disabled' }),
    ).toMatchObject({
      enabled: true,
      projectionEnabled: false,
      deliveryEnabled: true,
    });
    expect(
      resolveProcessorAlertingConfig({ SPECTRO_ALERT_DELIVERY_MODE: 'disabled' }),
    ).toMatchObject({
      enabled: true,
      projectionEnabled: true,
      deliveryEnabled: false,
    });
    expect(resolveProcessorAlertingConfig({ SPECTRO_ALERTING_MODE: 'disabled' })).toEqual({
      enabled: false,
      projectionEnabled: false,
      deliveryEnabled: false,
    });
  });

  it('bounds client clock tolerance and rejects unknown switches', () => {
    expect(() =>
      resolveProcessorAlertingConfig({ SPECTRO_ALERT_CLIENT_CLOCK_SKEW_MS: '900001' }),
    ).toThrow(/between 0 and 900000/);
    expect(() =>
      resolveProcessorAlertingConfig({ SPECTRO_ALERT_DELIVERY_MODE: 'optional' }),
    ).toThrow(/enabled or disabled/);
  });
});

describe('resolveProcessorEventAdmissionConfig', () => {
  it('defaults strictly to off and validates enabled settings', () => {
    expect(resolveProcessorEventAdmissionConfig({})).toEqual({ enabled: false });
    expect(resolveProcessorEventAdmissionConfig({ SPECTRO_EVENT_ADMISSION_MODE: 'off' })).toEqual({
      enabled: false,
    });
    expect(() =>
      resolveProcessorEventAdmissionConfig({ SPECTRO_EVENT_ADMISSION_MODE: 'shadow' }),
    ).toThrow(/off or enabled/);
    expect(() =>
      resolveProcessorEventAdmissionConfig({ SPECTRO_EVENT_ADMISSION_MODE: 'enabled' }),
    ).toThrow(/SPECTRO_EVENT_ADMISSION_POSTGRES_URL/);
    expect(() =>
      resolveProcessorEventAdmissionConfig({
        SPECTRO_EVENT_ADMISSION_MODE: 'enabled',
        SPECTRO_EVENT_ADMISSION_POSTGRES_URL:
          'postgres://spectro_processor_admission:proc_pw@127.0.0.1:5432/spectro',
      }),
    ).toThrow(/SPECTRO_QUOTA_KMS_REGION/);
    expect(() =>
      resolveProcessorEventAdmissionConfig({
        SPECTRO_EVENT_ADMISSION_MODE: 'enabled',
        SPECTRO_EVENT_ADMISSION_POSTGRES_URL:
          'postgres://spectro_api:api_pw@127.0.0.1:5432/spectro',
      }),
    ).toThrow(/dedicated least-privilege processor role/);
    expect(() =>
      resolveProcessorEventAdmissionConfig({
        SPECTRO_EVENT_ADMISSION_MODE: 'enabled',
        SPECTRO_EVENT_ADMISSION_POSTGRES_URL: 'postgres://127.0.0.1:5432/spectro',
      }),
    ).toThrow(/explicit least-privilege login username/);
    expect(() =>
      resolveProcessorEventAdmissionConfig({
        SPECTRO_EVENT_ADMISSION_MODE: 'enabled',
        SPECTRO_POSTGRES_URL: 'postgres://custom_api:pw@127.0.0.1:5432/spectro',
        SPECTRO_EVENT_ADMISSION_POSTGRES_URL: 'postgres://custom_api:pw@127.0.0.1:5432/spectro',
      }),
    ).toThrow(/distinct from SPECTRO_POSTGRES_URL/);
    expect(() =>
      resolveProcessorEventAdmissionConfig({
        SPECTRO_EVENT_ADMISSION_MODE: 'enabled',
        SPECTRO_INGEST_KEY_POSTGRES_URL: 'postgres://ingest_ro:pw@127.0.0.1:5432/spectro',
        SPECTRO_EVENT_ADMISSION_POSTGRES_URL: 'postgres://ingest_ro:pw@127.0.0.1:5432/spectro',
      }),
    ).toThrow(/distinct from SPECTRO_INGEST_KEY_POSTGRES_URL/);
    expect(() =>
      resolveProcessorEventAdmissionConfig({
        SPECTRO_EVENT_ADMISSION_MODE: 'enabled',
        SPECTRO_EVENT_ADMISSION_POSTGRES_URL:
          'postgres://spectro_processor_admission:proc_pw@127.0.0.1:5432/spectro',
        SPECTRO_QUOTA_CUSTODY_PROVIDER: 'local-test',
      }),
    ).toThrow(/aws-kms\+object-lock-s3/);

    const resolved = resolveProcessorEventAdmissionConfig({
      NODE_ENV: 'production',
      SPECTRO_EVENT_ADMISSION_MODE: 'enabled',
      SPECTRO_POSTGRES_URL: 'postgres://spectro_api:api_pw@127.0.0.1:5432/spectro',
      SPECTRO_EVENT_ADMISSION_POSTGRES_URL:
        'postgres://spectro_processor_admission:proc_pw@127.0.0.1:5432/spectro',
      SPECTRO_QUOTA_CUSTODY_PROVIDER: 'aws-kms+object-lock-s3',
      SPECTRO_QUOTA_KMS_REGION: 'us-east-1',
      SPECTRO_QUOTA_KMS_CURRENT_VERSION: '1',
      SPECTRO_QUOTA_KMS_KEYS_JSON: JSON.stringify({
        1: {
          kmsKeyId: 'arn:aws:kms:us-east-1:111122223333:key/11111111-1111-1111-1111-111111111111',
          knownAnswerMacHex: 'a'.repeat(64),
        },
      }),
      SPECTRO_QUOTA_S3_BUCKET: 'spectro-quota-custody-prod',
      SPECTRO_QUOTA_AWS_ACCESS_KEY_ID: 'AKIAFAKEKEY',
      SPECTRO_QUOTA_AWS_SECRET_ACCESS_KEY: 'FAKESECRET',
    });
    expect(resolved.enabled).toBe(true);
    if (!resolved.enabled) throw new Error('expected enabled config');
    expect(resolved.postgresUrl).toBe(
      'postgres://spectro_processor_admission:proc_pw@127.0.0.1:5432/spectro',
    );
    expect(resolved.custodyConfig.s3.bucket).toBe('spectro-quota-custody-prod');
  });
});

describe('resolveProcessorRetentionConfig', () => {
  const validManagedCustodyEnv = {
    SPECTRO_QUOTA_CUSTODY_PROVIDER: 'aws-kms+object-lock-s3',
    SPECTRO_QUOTA_KMS_REGION: 'us-east-1',
    SPECTRO_QUOTA_KMS_CURRENT_VERSION: '1',
    SPECTRO_QUOTA_KMS_KEYS_JSON: JSON.stringify({
      1: {
        kmsKeyId: 'arn:aws:kms:us-east-1:111122223333:key/11111111-1111-1111-1111-111111111111',
        knownAnswerMacHex: 'a'.repeat(64),
      },
    }),
    SPECTRO_QUOTA_S3_BUCKET: 'spectro-quota-custody-prod',
    SPECTRO_QUOTA_AWS_ACCESS_KEY_ID: 'AKIAFAKEKEY',
    SPECTRO_QUOTA_AWS_SECRET_ACCESS_KEY: 'FAKESECRET',
  };

  it('defaults strictly to off with zero custody config and requires managed custody plus valid clock skew when enabled', () => {
    expect(resolveProcessorRetentionConfig({})).toEqual({ enabled: false });
    expect(resolveProcessorRetentionConfig({ SPECTRO_RETENTION_MODE: 'off' })).toEqual({
      enabled: false,
    });
    expect(() => resolveProcessorRetentionConfig({ SPECTRO_RETENTION_MODE: 'enabled' })).toThrow(
      /SPECTRO_QUOTA_CUSTODY_PROVIDER|SPECTRO_QUOTA_KMS_REGION/u,
    );
    expect(() =>
      resolveProcessorRetentionConfig({
        SPECTRO_RETENTION_MODE: 'enabled',
        SPECTRO_QUOTA_CUSTODY_PROVIDER: 'local-test',
      }),
    ).toThrow(/aws-kms\+object-lock-s3/u);
    expect(() =>
      resolveProcessorRetentionConfig({
        SPECTRO_RETENTION_MODE: 'enabled',
        SPECTRO_RETENTION_MAX_CLOCK_SKEW_MS: '60001',
        ...validManagedCustodyEnv,
      }),
    ).toThrow(/between 0 and 60000/u);
    expect(() =>
      resolveProcessorRetentionConfig({
        SPECTRO_RETENTION_MODE: 'enabled',
        SPECTRO_RETENTION_MAX_CLOCK_SKEW_MS: '5000ms',
        ...validManagedCustodyEnv,
      }),
    ).toThrow(/between 0 and 60000/u);
    expect(() =>
      resolveProcessorRetentionConfig({
        SPECTRO_RETENTION_MODE: 'enabled',
        SPECTRO_RETENTION_MAX_CLOCK_SKEW_MS: '-1',
        ...validManagedCustodyEnv,
      }),
    ).toThrow(/between 0 and 60000/u);

    const resolvedDefault = resolveProcessorRetentionConfig({
      SPECTRO_RETENTION_MODE: 'enabled',
      ...validManagedCustodyEnv,
    });
    expect(resolvedDefault.enabled).toBe(true);
    if (!resolvedDefault.enabled) throw new Error('expected enabled config');
    expect(resolvedDefault.maxClockSkewMs).toBe(5_000);
    expect(resolvedDefault.custodyConfig.s3.bucket).toBe('spectro-quota-custody-prod');

    const resolvedCustom = resolveProcessorRetentionConfig({
      SPECTRO_RETENTION_MODE: 'enabled',
      SPECTRO_RETENTION_MAX_CLOCK_SKEW_MS: '2500',
      ...validManagedCustodyEnv,
    });
    expect(resolvedCustom).toMatchObject({ enabled: true, maxClockSkewMs: 2_500 });

    expect(() => resolveProcessorRetentionConfig({ SPECTRO_RETENTION_MODE: 'logical' })).toThrow(
      /off or enabled/u,
    );
    expect(() => resolveProcessorRetentionConfig({ SPECTRO_RETENTION_MODE: 'physical' })).toThrow(
      /off or enabled/u,
    );
  });
});
