import postgres, { type Sql } from 'postgres';
import { z } from 'zod';

import { organizationRoleAllows, type OrganizationRole } from './organization-permissions.js';
import {
  ProjectUsageAccessDeniedError,
  ProjectUsageQuotaUnavailableError,
  type ProjectUsageResourceSummary,
  type ProjectUsageStore,
  type ProjectUsageSummary,
} from './project-usage.js';

const nonNegSafeInt = z.number().int().nonnegative().safe();
const posSafeInt = z.number().int().positive().safe();

const resourceRowSchema = z
  .object({
    confirmed: nonNegSafeInt,
    pending: nonNegSafeInt,
    limit: nonNegSafeInt.nullable(),
    remaining: nonNegSafeInt.nullable(),
  })
  .strict();

const environmentRowSchema = z
  .object({
    environment: z.string().min(1).max(64),
    events: z
      .object({
        confirmed: nonNegSafeInt,
        pending: nonNegSafeInt,
      })
      .strict(),
    bytes: z
      .object({
        confirmed: nonNegSafeInt,
        pending: nonNegSafeInt,
      })
      .strict(),
  })
  .strict();

const usageUnavailableRowSchema = z
  .object({
    status: z.literal('quota_unavailable'),
  })
  .strict();

const usageRowSchema = z.discriminatedUnion('status', [
  usageUnavailableRowSchema,
  z
    .object({
      status: z.literal('ok'),
      project_id: z.string().min(1).max(128),
      policy_revision: posSafeInt.nullable(),
      mode: z.enum(['off', 'shadow', 'enforce']),
      generated_at_ms: nonNegSafeInt,
      period_start_ms: nonNegSafeInt,
      period_reset_at_ms: nonNegSafeInt,
      events: resourceRowSchema,
      bytes: resourceRowSchema,
      environments: z.array(environmentRowSchema),
      previous_periods_pending_count: nonNegSafeInt,
    })
    .strict(),
]);

function isQuotaUnavailableError(error: unknown): boolean {
  return error instanceof Error && error.message === 'quota_unavailable';
}

function assertRemainingConsistency(
  resource: string,
  row: ProjectUsageResourceSummary,
  mode: 'off' | 'shadow' | 'enforce',
): void {
  if (mode === 'off') {
    if (row.limit !== null || row.remaining !== null) {
      throw new Error(`Invalid off-mode quota bounds for ${resource}`);
    }
    return;
  }
  if (row.limit === null || row.remaining === null) {
    throw new Error(`Missing quota bounds for ${resource}`);
  }
  const expectedRemaining = Math.max(row.limit - row.confirmed - row.pending, 0);
  if (row.remaining !== expectedRemaining) {
    throw new Error(`Inconsistent remaining quota for ${resource}`);
  }
}

export function parseProjectUsageRow(raw: unknown): ProjectUsageSummary {
  const row = usageRowSchema.parse(raw);
  if (row.status === 'quota_unavailable') {
    throw new ProjectUsageQuotaUnavailableError();
  }
  assertRemainingConsistency('events', row.events, row.mode);
  assertRemainingConsistency('bytes', row.bytes, row.mode);

  return {
    projectId: row.project_id,
    policyRevision: row.policy_revision,
    mode: row.mode,
    generatedAt: new Date(row.generated_at_ms).toISOString(),
    periodStart: new Date(row.period_start_ms).toISOString(),
    periodResetAt: new Date(row.period_reset_at_ms).toISOString(),
    events: {
      confirmed: row.events.confirmed,
      pending: row.events.pending,
      limit: row.events.limit,
      remaining: row.events.remaining,
    },
    bytes: {
      confirmed: row.bytes.confirmed,
      pending: row.bytes.pending,
      limit: row.bytes.limit,
      remaining: row.bytes.remaining,
      unit: 'bytes',
    },
    environments: row.environments.map((env) => ({
      environment: env.environment,
      events: {
        confirmed: env.events.confirmed,
        pending: env.events.pending,
      },
      bytes: {
        confirmed: env.bytes.confirmed,
        pending: env.bytes.pending,
        unit: 'bytes',
      },
    })),
    previousPeriodsPendingCount: row.previous_periods_pending_count,
  };
}

export class PostgresProjectUsageStore implements ProjectUsageStore {
  readonly #sql: Sql;

  // The caller owns the shared pool unless created via createPostgresProjectUsageStore.
  constructor(sql: Sql) {
    this.#sql = sql;
  }

  async close(): Promise<void> {
    await this.#sql.end();
  }

  async getForUser(input: {
    readonly userId: string;
    readonly projectId: string;
  }): Promise<ProjectUsageSummary> {
    return this.#sql.begin(async (tx) => {
      const [membership] = await tx<{ readonly role: OrganizationRole }[]>`
        SELECT membership.role
        FROM projects AS project
        JOIN organization_memberships AS membership
          ON membership.organization_id = project.organization_id
        JOIN console_users AS person
          ON person.id = membership.user_id
        WHERE project.id = ${input.projectId}
          AND person.id = ${input.userId}
          AND person.disabled_at IS NULL
        FOR SHARE OF membership, person
      `;
      if (membership === undefined || !organizationRoleAllows(membership.role, 'project:read')) {
        throw new ProjectUsageAccessDeniedError();
      }
      let row;
      try {
        [row] = await tx<{ readonly usage: unknown }[]>`
          SELECT quota.get_project_usage(${input.projectId}) AS usage
        `;
      } catch (error) {
        if (isQuotaUnavailableError(error)) {
          throw new ProjectUsageQuotaUnavailableError();
        }
        throw error;
      }
      if (row === undefined) {
        throw new Error('Quota usage read returned no row');
      }
      return parseProjectUsageRow(row.usage);
    });
  }

  async getForProject(input: { readonly projectId: string }): Promise<ProjectUsageSummary> {
    let row;
    try {
      [row] = await this.#sql<{ readonly usage: unknown }[]>`
        SELECT quota.get_project_usage(${input.projectId}) AS usage
      `;
    } catch (error) {
      if (isQuotaUnavailableError(error)) {
        throw new ProjectUsageQuotaUnavailableError();
      }
      throw error;
    }
    if (row === undefined) {
      throw new Error('Quota usage read returned no row');
    }
    return parseProjectUsageRow(row.usage);
  }
}

export function createPostgresProjectUsageStore(
  environment: NodeJS.ProcessEnv,
): PostgresProjectUsageStore {
  const sql = postgres(
    environment.SPECTRO_POSTGRES_URL ?? 'postgres://spectro:spectro_local@127.0.0.1:5432/spectro',
    { max: 10 },
  );
  return new PostgresProjectUsageStore(sql);
}
