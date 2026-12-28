import {
  DEFAULT_RETENTION_MAX_CLOCK_SKEW_MS,
  createRetentionPolicyPort,
  resolveTrustedProcessorNowMs,
  type QuotaExternalPolicyCustody,
  type RetentionPolicyPort,
  type RetentionPolicyReadOptions,
  type RetentionState,
} from '@spectro/pipeline';
import type { Sql, TransactionSql } from 'postgres';

export interface PostgresProcessorRetentionPolicyRepositoryOptions {
  readonly policyProtection?: QuotaExternalPolicyCustody;
  readonly clock?: () => number;
}

export interface VerifyProcessorRetentionClockSkewOptions {
  readonly maxClockSkewMs?: number;
  readonly clock?: () => number;
}

/**
 * Least-privilege read-only repository calling strictly
 * `quota.get_retention_state()` (granted to `spectro_quota_processor` and
 * `spectro_quota_reader`). Performs no direct queries on `quota.*` tables.
 */
export class PostgresProcessorRetentionPolicyRepository implements RetentionPolicyPort {
  readonly #port: RetentionPolicyPort;

  constructor(
    sql: Sql | TransactionSql,
    options: PostgresProcessorRetentionPolicyRepositoryOptions = {},
  ) {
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
 * Verifies at startup that the processor PostgreSQL session holds `EXECUTE` on
 * `quota.get_retention_state()`, failing closed if migration 016 or role
 * grants are missing.
 */
export async function verifyProcessorRetentionPrivileges(sql: Sql): Promise<void> {
  const [row] = await sql<{ readonly can_read_retention: boolean }[]>`
    SELECT has_function_privilege(
      current_user,
      'quota.get_retention_state()',
      'EXECUTE'
    ) AS can_read_retention
  `;
  if (row?.can_read_retention !== true) {
    throw new Error(
      'Processor database role is missing required EXECUTE privilege on quota.get_retention_state().',
    );
  }
}

/**
 * Verifies at startup (before connecting to JetStream) that the processor host
 * clock is not ahead of trusted PostgreSQL `clock_timestamp()` beyond
 * `maxClockSkewMs` and that retention policy state/custody floor are readable.
 */
export async function verifyProcessorRetentionClockSkew(
  retentionPolicy: RetentionPolicyPort,
  options: VerifyProcessorRetentionClockSkewOptions = {},
): Promise<void> {
  const clock = options.clock ?? Date.now;
  const state = await retentionPolicy.getRetentionState({ clock });
  resolveTrustedProcessorNowMs({
    hostNowMs: state.observedHostNowMs ?? clock(),
    trustedDbNowMs: state.serverNowMs,
    recoveryFloorMs: state.recoveryFloorMs,
    maxClockSkewMs: options.maxClockSkewMs ?? DEFAULT_RETENTION_MAX_CLOCK_SKEW_MS,
  });
}
