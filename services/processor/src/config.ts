import { createArtifactBlobStoreFromEnv, type ArtifactBlobStore } from '@spectro/artifacts';

export type ProcessorSymbolicationConfig =
  | { readonly enabled: false }
  | {
      readonly enabled: true;
      readonly postgresUrl: string;
      readonly blobStore: ArtifactBlobStore;
    };

/**
 * Resolves processor symbolication configuration, failing closed when required
 * PostgreSQL or artifact blob store settings are missing or partially configured.
 *
 * Set `SPECTRO_SYMBOLICATION_MODE=disabled` only for explicit quiesced rollback
 * or legacy checkpoint recovery drills that lack the ADR-059 control-plane tables.
 */
export function resolveProcessorSymbolicationConfig(
  env: NodeJS.ProcessEnv = process.env,
): ProcessorSymbolicationConfig {
  const mode = env.SPECTRO_SYMBOLICATION_MODE;
  if (mode === 'disabled') {
    return { enabled: false };
  }
  if (mode !== undefined && mode !== 'enabled') {
    throw new Error('SPECTRO_SYMBOLICATION_MODE must be enabled or disabled.');
  }

  const postgresUrl = env.SPECTRO_POSTGRES_URL?.trim();
  if (!postgresUrl) {
    throw new Error(
      'Processor symbolication requires SPECTRO_POSTGRES_URL (set SPECTRO_SYMBOLICATION_MODE=disabled only for explicit rollback/recovery).',
    );
  }

  const blobStore = createArtifactBlobStoreFromEnv(env);
  if (blobStore === undefined) {
    throw new Error(
      'Processor symbolication requires SPECTRO_ARTIFACTS_DIR or complete SPECTRO_ARTIFACTS_S3_* configuration.',
    );
  }

  return { enabled: true, postgresUrl, blobStore };
}
