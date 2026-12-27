import { describe, expect, it } from 'vitest';

import {
  resolveProcessorAlertingConfig,
  resolveProcessorEventAdmissionConfig,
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
    expect(
      resolveProcessorEventAdmissionConfig({
        SPECTRO_EVENT_ADMISSION_MODE: 'enabled',
        SPECTRO_EVENT_ADMISSION_POSTGRES_URL: 'postgres://processor@127.0.0.1:5432/spectro',
      }),
    ).toEqual({
      enabled: true,
      postgresUrl: 'postgres://processor@127.0.0.1:5432/spectro',
    });
  });
});
