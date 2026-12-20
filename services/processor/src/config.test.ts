import { describe, expect, it } from 'vitest';

import { resolveProcessorSymbolicationConfig } from './config.js';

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
