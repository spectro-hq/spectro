import {
  createRetentionPolicyPort,
  resolveManagedQuotaCustodyConfigFromEnv,
  type ManagedQuotaCustodyConfig,
  type QuotaExternalPolicyCustody,
  type RetentionPolicyPort,
  type RetentionPolicyReadOptions,
  type RetentionState,
} from '@spectro/pipeline';
import type { Sql, TransactionSql } from 'postgres';

export type ApiRetentionConfig =
  | { readonly enabled: false }
  | {
      readonly enabled: true;
      readonly postgresUrl: string;
      readonly custodyConfig: ManagedQuotaCustodyConfig;
    };

/**
 * Resolves opt-in logical retention filtering configuration for the Product API.
 * Strictly defaults to `off` until Gates C1, C3, and C4 are cleared and an
 * operator explicitly enables logical expiry.
 */
export function resolveApiRetentionConfig(
  environment: NodeJS.ProcessEnv = process.env,
): ApiRetentionConfig {
  const mode = environment.SPECTRO_RETENTION_MODE;
  if (mode === undefined || mode === 'off') {
    return { enabled: false };
  }
  if (mode !== 'enabled') {
    throw new Error('SPECTRO_RETENTION_MODE must be off or enabled.');
  }
  const postgresUrl = environment.SPECTRO_POSTGRES_URL?.trim();
  if (!postgresUrl) {
    throw new Error('SPECTRO_RETENTION_MODE=enabled requires SPECTRO_POSTGRES_URL.');
  }
  const custodyConfig = resolveManagedQuotaCustodyConfigFromEnv(environment);
  return { enabled: true, postgresUrl, custodyConfig };
}

export interface PostgresRetentionPolicyRepositoryOptions {
  readonly policyProtection?: QuotaExternalPolicyCustody;
  readonly clock?: () => number;
}

/**
 * Least-privilege read-only repository calling strictly
 * `quota.get_retention_state()` (granted to `spectro_quota_reader`, inherited
 * by `spectro_api`). Performs no direct queries on `quota.*` tables.
 */
export class PostgresRetentionPolicyRepository implements RetentionPolicyPort {
  readonly #port: RetentionPolicyPort;

  constructor(sql: Sql | TransactionSql, options: PostgresRetentionPolicyRepositoryOptions = {}) {
    this.#port = createRetentionPolicyPort(async () => {
      const [row] = await sql<{ readonly state: unknown }[]>`
        SELECT quota.get_retention_state() AS state
      `;
      return row?.state;
    }, options);
  }

  async getRetentionState(options?: RetentionPolicyReadOptions): Promise<RetentionState> {
    return this.#port.getRetentionState(options);
  }
}

/**
 * Verifies at startup that the API PostgreSQL session holds `EXECUTE` on
 * `quota.get_retention_state()`, failing closed if migration 016 or role
 * grants are missing.
 */
export async function verifyApiRetentionPrivileges(sql: Sql): Promise<void> {
  const [row] = await sql<{ readonly can_read_retention: boolean }[]>`
    SELECT has_function_privilege(
      current_user,
      'quota.get_retention_state()',
      'EXECUTE'
    ) AS can_read_retention
  `;
  if (row?.can_read_retention !== true) {
    throw new Error(
      'API database role is missing required EXECUTE privilege on quota.get_retention_state().',
    );
  }
}
