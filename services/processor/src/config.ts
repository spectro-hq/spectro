import { createArtifactBlobStoreFromEnv, type ArtifactBlobStore } from '@spectro/artifacts';
import {
  DEFAULT_RETENTION_MAX_CLOCK_SKEW_MS,
  resolveManagedQuotaCustodyConfigFromEnv,
  type ManagedQuotaCustodyConfig,
} from '@spectro/pipeline';

const FORBIDDEN_EVENT_ADMISSION_ROLES = new Set<string>([
  'spectro_admin',
  'spectro_migrator',
  'spectro_api',
  'spectro_ingest',
  'spectro_quota_owner',
]);

function parsePostgresEndpoint(
  raw: string,
  envName: string,
): { readonly normalizedTarget: string; readonly username: string } {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${envName} must be a valid PostgreSQL URL.`);
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error(`${envName} must use postgres:// or postgresql://.`);
  }
  const username = decodeURIComponent(parsed.username);
  const host = parsed.hostname.toLowerCase();
  const port = parsed.port || '5432';
  const dbPath = parsed.pathname.replace(/^\/+/u, '');
  return {
    normalizedTarget: `${host}:${port}/${dbPath}|${username}`,
    username,
  };
}

export type ProcessorAlertingConfig =
  | {
      readonly enabled: false;
      readonly projectionEnabled: false;
      readonly deliveryEnabled: false;
    }
  | {
      readonly enabled: true;
      readonly projectionEnabled: boolean;
      readonly deliveryEnabled: boolean;
      readonly allowedClientClockSkewMs: number;
    };

export function resolveProcessorAlertingConfig(
  env: NodeJS.ProcessEnv = process.env,
): ProcessorAlertingConfig {
  const mode = env.SPECTRO_ALERTING_MODE;
  const projectionMode = env.SPECTRO_REGRESSION_PROJECTION_MODE;
  const deliveryMode = env.SPECTRO_ALERT_DELIVERY_MODE;
  for (const [name, value] of [
    ['SPECTRO_ALERTING_MODE', mode],
    ['SPECTRO_REGRESSION_PROJECTION_MODE', projectionMode],
    ['SPECTRO_ALERT_DELIVERY_MODE', deliveryMode],
  ] as const) {
    if (value !== undefined && value !== 'enabled' && value !== 'disabled') {
      throw new Error(`${name} must be enabled or disabled.`);
    }
  }
  if (mode === 'disabled') {
    return { enabled: false, projectionEnabled: false, deliveryEnabled: false };
  }
  const projectionEnabled = projectionMode !== 'disabled';
  const deliveryEnabled = deliveryMode !== 'disabled';
  if (!projectionEnabled && !deliveryEnabled) {
    return { enabled: false, projectionEnabled: false, deliveryEnabled: false };
  }
  const skew = Number(env.SPECTRO_ALERT_CLIENT_CLOCK_SKEW_MS ?? '300000');
  if (!Number.isInteger(skew) || skew < 0 || skew > 900_000) {
    throw new Error('SPECTRO_ALERT_CLIENT_CLOCK_SKEW_MS must be between 0 and 900000.');
  }
  return { enabled: true, projectionEnabled, deliveryEnabled, allowedClientClockSkewMs: skew };
}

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

export type ProcessorEventAdmissionConfig =
  | { readonly enabled: false }
  | {
      readonly enabled: true;
      readonly postgresUrl: string;
      readonly custodyConfig: ManagedQuotaCustodyConfig;
    };

/**
 * Resolves event-level first-admission verification configuration. It defaults
 * strictly to `off` until C1-C4 gates and managed key custody are ready.
 */
export function resolveProcessorEventAdmissionConfig(
  env: NodeJS.ProcessEnv = process.env,
): ProcessorEventAdmissionConfig {
  const mode = env.SPECTRO_EVENT_ADMISSION_MODE;
  if (mode === undefined || mode === 'off') {
    return { enabled: false };
  }
  if (mode !== 'enabled') {
    throw new Error('SPECTRO_EVENT_ADMISSION_MODE must be off or enabled.');
  }

  const postgresUrl = env.SPECTRO_EVENT_ADMISSION_POSTGRES_URL?.trim();
  if (!postgresUrl) {
    throw new Error(
      'SPECTRO_EVENT_ADMISSION_MODE=enabled requires SPECTRO_EVENT_ADMISSION_POSTGRES_URL.',
    );
  }
  const admissionEndpoint = parsePostgresEndpoint(
    postgresUrl,
    'SPECTRO_EVENT_ADMISSION_POSTGRES_URL',
  );
  if (admissionEndpoint.username.length < 1) {
    throw new Error(
      'SPECTRO_EVENT_ADMISSION_POSTGRES_URL must include an explicit least-privilege login username.',
    );
  }
  if (FORBIDDEN_EVENT_ADMISSION_ROLES.has(admissionEndpoint.username)) {
    throw new Error(
      'SPECTRO_EVENT_ADMISSION_POSTGRES_URL must use a dedicated least-privilege processor role.',
    );
  }
  for (const [envName, rawUrl] of [
    ['SPECTRO_POSTGRES_URL', env.SPECTRO_POSTGRES_URL?.trim()],
    ['SPECTRO_INGEST_KEY_POSTGRES_URL', env.SPECTRO_INGEST_KEY_POSTGRES_URL?.trim()],
    ['SPECTRO_QUOTA_RESERVER_POSTGRES_URL', env.SPECTRO_QUOTA_RESERVER_POSTGRES_URL?.trim()],
  ] as const) {
    if (!rawUrl) continue;
    const otherEndpoint = parsePostgresEndpoint(rawUrl, envName);
    if (
      postgresUrl === rawUrl ||
      admissionEndpoint.normalizedTarget === otherEndpoint.normalizedTarget ||
      admissionEndpoint.username === otherEndpoint.username
    ) {
      throw new Error(`SPECTRO_EVENT_ADMISSION_POSTGRES_URL must be distinct from ${envName}.`);
    }
  }
  const custodyConfig = resolveManagedQuotaCustodyConfigFromEnv(env);
  return { enabled: true, postgresUrl, custodyConfig };
}

export type ProcessorRetentionConfig =
  | { readonly enabled: false }
  | {
      readonly enabled: true;
      readonly custodyConfig: ManagedQuotaCustodyConfig;
      readonly maxClockSkewMs: number;
    };

/**
 * Resolves logical retention enforcement configuration for the processor and
 * alert threshold evaluator. Defaults strictly to `off` until Gates C1, C3,
 * and C4 are cleared and an operator explicitly enables logical expiry.
 */
export function resolveProcessorRetentionConfig(
  env: NodeJS.ProcessEnv = process.env,
): ProcessorRetentionConfig {
  const mode = env.SPECTRO_RETENTION_MODE;
  if (mode === undefined || mode === 'off') {
    return { enabled: false };
  }
  if (mode !== 'enabled') {
    throw new Error('SPECTRO_RETENTION_MODE must be off or enabled.');
  }
  const rawSkew = env.SPECTRO_RETENTION_MAX_CLOCK_SKEW_MS;
  let maxClockSkewMs = DEFAULT_RETENTION_MAX_CLOCK_SKEW_MS;
  if (rawSkew !== undefined) {
    if (!/^\d+$/u.test(rawSkew)) {
      throw new Error('SPECTRO_RETENTION_MAX_CLOCK_SKEW_MS must be between 0 and 60000.');
    }
    maxClockSkewMs = Number(rawSkew);
    if (!Number.isSafeInteger(maxClockSkewMs) || maxClockSkewMs < 0 || maxClockSkewMs > 60_000) {
      throw new Error('SPECTRO_RETENTION_MAX_CLOCK_SKEW_MS must be between 0 and 60000.');
    }
  }
  const custodyConfig = resolveManagedQuotaCustodyConfigFromEnv(env);
  return { enabled: true, custodyConfig, maxClockSkewMs };
}
