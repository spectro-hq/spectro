import {
  resolveManagedQuotaCustodyConfigFromEnv,
  type ManagedQuotaCustodyConfig,
} from '@spectro/pipeline';

const DEFAULT_LEASE_MS = 60_000;
const DEFAULT_PUBLISH_TIMEOUT_MS = 15_000;
const DEFAULT_LEASE_SAFETY_MARGIN_MS = 1_000;

const FORBIDDEN_QUOTA_RESERVER_ROLES = new Set<string>([
  'spectro_admin',
  'spectro_migrator',
  'spectro_api',
  'spectro_ingest',
  'spectro_quota_owner',
]);

export function ingestApiKeyFrom(environment: NodeJS.ProcessEnv): string {
  const apiKey = environment.SPECTRO_INGEST_API_KEY;
  if (apiKey?.trim()) return apiKey;
  if (environment.NODE_ENV === 'production') {
    throw new Error('SPECTRO_INGEST_API_KEY is required in production.');
  }
  return 'sp_local_dev';
}

export function ingestWriteKeyDatabaseUrlFrom(environment: NodeJS.ProcessEnv): string | undefined {
  const url = environment.SPECTRO_INGEST_KEY_POSTGRES_URL;
  if (url?.trim()) return url;
  if (environment.NODE_ENV === 'production') {
    throw new Error('SPECTRO_INGEST_KEY_POSTGRES_URL is required in production.');
  }
  return undefined;
}

interface ParsedPostgresEndpoint {
  readonly normalizedTarget: string;
  readonly username: string;
}

function parsePostgresUrl(raw: string, envName: string): ParsedPostgresEndpoint {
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

function parseIntegerEnv(
  raw: string | undefined,
  envName: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const trimmed = raw.trim();
  if (!/^[0-9]+$/u.test(trimmed)) {
    throw new Error(`${envName} must be an integer.`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${envName} must be between ${String(min)} and ${String(max)}.`);
  }
  return value;
}

export type IngestQuotaAdmissionConfig =
  | { readonly enabled: false }
  | {
      readonly enabled: true;
      readonly reserverPostgresUrl: string;
      readonly custodyConfig: ManagedQuotaCustodyConfig;
      readonly leaseMs: number;
      readonly publishTimeoutMs: number;
      readonly leaseSafetyMarginMs: number;
    };

/**
 * Resolves opt-in quota admission configuration for `apps/ingest/src/server.ts`.
 * Defaults strictly to `off`; live activation switches remain gated on C1-C4.
 */
export function resolveIngestQuotaAdmissionConfig(
  environment: NodeJS.ProcessEnv = process.env,
): IngestQuotaAdmissionConfig {
  const mode = environment.SPECTRO_QUOTA_ADMISSION_MODE;
  if (mode === undefined || mode === 'off') {
    return { enabled: false };
  }
  if (mode !== 'enabled') {
    throw new Error('SPECTRO_QUOTA_ADMISSION_MODE must be off or enabled.');
  }

  const writeKeyPostgresUrl = environment.SPECTRO_INGEST_KEY_POSTGRES_URL?.trim();
  if (!writeKeyPostgresUrl) {
    throw new Error(
      'SPECTRO_QUOTA_ADMISSION_MODE=enabled requires SPECTRO_INGEST_KEY_POSTGRES_URL.',
    );
  }
  const reserverPostgresUrl = environment.SPECTRO_QUOTA_RESERVER_POSTGRES_URL?.trim();
  if (!reserverPostgresUrl) {
    throw new Error(
      'SPECTRO_QUOTA_ADMISSION_MODE=enabled requires SPECTRO_QUOTA_RESERVER_POSTGRES_URL.',
    );
  }

  const writeKeyEndpoint = parsePostgresUrl(writeKeyPostgresUrl, 'SPECTRO_INGEST_KEY_POSTGRES_URL');
  const reserverEndpoint = parsePostgresUrl(
    reserverPostgresUrl,
    'SPECTRO_QUOTA_RESERVER_POSTGRES_URL',
  );

  if (reserverEndpoint.username.length < 1) {
    throw new Error(
      'SPECTRO_QUOTA_RESERVER_POSTGRES_URL must include an explicit least-privilege login username.',
    );
  }
  if (FORBIDDEN_QUOTA_RESERVER_ROLES.has(reserverEndpoint.username)) {
    throw new Error(
      'SPECTRO_QUOTA_RESERVER_POSTGRES_URL must use a dedicated least-privilege reservation role.',
    );
  }
  if (
    reserverPostgresUrl === writeKeyPostgresUrl ||
    reserverEndpoint.normalizedTarget === writeKeyEndpoint.normalizedTarget ||
    (reserverEndpoint.username.length > 0 &&
      reserverEndpoint.username === writeKeyEndpoint.username)
  ) {
    throw new Error(
      'SPECTRO_QUOTA_RESERVER_POSTGRES_URL must be distinct from SPECTRO_INGEST_KEY_POSTGRES_URL.',
    );
  }

  for (const [envName, rawUrl] of [
    ['SPECTRO_POSTGRES_URL', environment.SPECTRO_POSTGRES_URL?.trim()],
    [
      'SPECTRO_EVENT_ADMISSION_POSTGRES_URL',
      environment.SPECTRO_EVENT_ADMISSION_POSTGRES_URL?.trim(),
    ],
  ] as const) {
    if (!rawUrl) continue;
    const otherEndpoint = parsePostgresUrl(rawUrl, envName);
    if (
      reserverPostgresUrl === rawUrl ||
      reserverEndpoint.normalizedTarget === otherEndpoint.normalizedTarget ||
      reserverEndpoint.username === otherEndpoint.username
    ) {
      throw new Error(`SPECTRO_QUOTA_RESERVER_POSTGRES_URL must be distinct from ${envName}.`);
    }
  }

  const custodyConfig = resolveManagedQuotaCustodyConfigFromEnv(environment);
  const leaseMs = parseIntegerEnv(
    environment.SPECTRO_QUOTA_LEASE_MS,
    'SPECTRO_QUOTA_LEASE_MS',
    DEFAULT_LEASE_MS,
    50,
    300_000,
  );
  const publishTimeoutMs = parseIntegerEnv(
    environment.SPECTRO_QUOTA_PUBLISH_TIMEOUT_MS,
    'SPECTRO_QUOTA_PUBLISH_TIMEOUT_MS',
    DEFAULT_PUBLISH_TIMEOUT_MS,
    1,
    299_999,
  );
  const leaseSafetyMarginMs = parseIntegerEnv(
    environment.SPECTRO_QUOTA_LEASE_SAFETY_MARGIN_MS,
    'SPECTRO_QUOTA_LEASE_SAFETY_MARGIN_MS',
    DEFAULT_LEASE_SAFETY_MARGIN_MS,
    1,
    299_999,
  );
  if (publishTimeoutMs + leaseSafetyMarginMs >= leaseMs) {
    throw new Error(
      'SPECTRO_QUOTA_PUBLISH_TIMEOUT_MS plus SPECTRO_QUOTA_LEASE_SAFETY_MARGIN_MS must be strictly shorter than SPECTRO_QUOTA_LEASE_MS.',
    );
  }

  return {
    enabled: true,
    reserverPostgresUrl,
    custodyConfig,
    leaseMs,
    publishTimeoutMs,
    leaseSafetyMarginMs,
  };
}
