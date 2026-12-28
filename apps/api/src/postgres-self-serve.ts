import { createHash, randomBytes } from 'node:crypto';
import postgres, { type Sql, type TransactionSql } from 'postgres';

import { organizationRoleAllows, type OrganizationRole } from './organization-permissions.js';
import type { ProjectWriteKeySummary } from './project-write-keys.js';
import {
  EmailVerificationRequiredError,
  OnboardingAccessDeniedError,
  OnboardingLimitError,
  OnboardingRateLimitError,
  type BootstrapInput,
  type BootstrapResult,
  type SelfServeLimits,
  type SelfServeStore,
} from './self-serve.js';

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

interface AttemptRow {
  readonly id: string;
  readonly organization_id: string;
  readonly organization_name: string;
  readonly role: OrganizationRole | null;
  readonly project_id: string;
  readonly project_name: string;
  readonly environment: string;
  readonly write_key_id: string;
  readonly label: string;
  readonly key_hint: string;
  readonly allowed_origins: readonly string[];
  readonly created_at: Date;
  readonly revoked_at: Date | null;
}

async function existingAttempt(
  sql: TransactionSql,
  userId: string,
  hash: Buffer,
): Promise<BootstrapResult | undefined> {
  const [row] = await sql<AttemptRow[]>`
    SELECT a.id, a.organization_id, o.name AS organization_name, m.role,
      a.project_id, p.name AS project_name, a.environment, a.write_key_id,
      k.label, k.key_hint, k.allowed_origins, k.created_at, k.revoked_at
    FROM onboarding_attempts a
    JOIN organizations o ON o.id = a.organization_id
    JOIN projects p ON p.id = a.project_id AND p.organization_id = o.id
    JOIN project_write_keys k ON k.id = a.write_key_id AND k.project_id = p.id AND k.environment = a.environment
    LEFT JOIN organization_memberships m ON m.organization_id = o.id AND m.user_id = a.user_id
    WHERE a.user_id = ${userId} AND a.idempotency_key_hash = ${hash}
  `;
  if (!row) return undefined;
  // A previous creator can since have been removed or demoted.
  if (!row.role || !organizationRoleAllows(row.role, 'project:manage'))
    throw new OnboardingAccessDeniedError();
  return {
    replayed: true,
    attemptId: row.id,
    organization: { id: row.organization_id, name: row.organization_name, role: row.role },
    project: {
      id: row.project_id,
      organizationId: row.organization_id,
      name: row.project_name,
      environments: [row.environment],
    },
    writeKey: {
      id: row.write_key_id,
      environment: row.environment,
      label: row.label,
      keyHint: row.key_hint,
      allowedOrigins: row.allowed_origins,
      createdAt: row.created_at.toISOString(),
      revokedAt: row.revoked_at?.toISOString() ?? null,
    },
  };
}

async function enforceLimits(
  sql: TransactionSql,
  userId: string,
  limits: SelfServeLimits,
): Promise<void> {
  const [usage] = await sql<{ attempts: number; retry: number | null; organizations: number }[]>`
    SELECT count(*)::int AS attempts,
      ceil(extract(epoch FROM (min(created_at) + interval '24 hours' - now())))::int AS retry,
      (SELECT count(*)::int FROM workspace_audit_log
        WHERE actor_id = ${userId} AND action = 'organization.created') AS organizations
    FROM onboarding_attempts
    WHERE user_id = ${userId} AND created_at > now() - interval '24 hours'
  `;
  if (!usage) throw new Error('Onboarding limits unavailable');
  if (usage.attempts >= limits.maxAttemptsPerUserPerDay)
    throw new OnboardingRateLimitError(usage.retry ?? 86_400);
  // Each new organization starts empty. This transaction inserts exactly one of each child.
  if (
    usage.organizations >= limits.maxAutoOrgsPerUser ||
    limits.maxProjectsPerOrg < 1 ||
    limits.maxEnvironmentsPerProject < 1 ||
    limits.maxActiveKeysPerScope < 1
  )
    throw new OnboardingLimitError();
}

async function provision(
  sql: TransactionSql,
  input: BootstrapInput,
  hash: Buffer,
): Promise<BootstrapResult> {
  const { userId, organizationName, projectName, environment, allowedOrigins } = input;
  const organizationId = `org_${randomBytes(16).toString('base64url')}`;
  const projectId = `prj_${randomBytes(16).toString('base64url')}`;
  const keyId = `key_${randomBytes(16).toString('base64url')}`;
  const attemptId = `onb_${randomBytes(16).toString('base64url')}`;
  const key = `spk_${randomBytes(32).toString('base64url')}`;
  const keyHint = `${key.slice(0, 12)}…${key.slice(-4)}`;
  const label = 'Default browser key';
  await sql`INSERT INTO organizations (id, name) VALUES (${organizationId}, ${organizationName})`;
  await sql`INSERT INTO organization_memberships (organization_id, user_id, role) VALUES (${organizationId}, ${userId}, 'owner')`;
  await sql`INSERT INTO projects (id, organization_id, name) VALUES (${projectId}, ${organizationId}, ${projectName})`;
  await sql`INSERT INTO project_environments (project_id, name) VALUES (${projectId}, ${environment})`;
  const [created] = await sql<{ created_at: Date }[]>`
    INSERT INTO project_write_keys (id, project_id, environment, label, verifier, key_hint, allowed_origins, created_by)
    VALUES (${keyId}, ${projectId}, ${environment}, ${label}, ${digest(key)}, ${keyHint}, ${sql.json(allowedOrigins)}, ${userId})
    RETURNING created_at
  `;
  if (!created) throw new Error('Write key was not created');
  await sql`
    INSERT INTO onboarding_attempts (id, user_id, idempotency_key_hash, state, organization_id, project_id, environment, write_key_id, expires_at)
    VALUES (${attemptId}, ${userId}, ${hash}, 'completed', ${organizationId}, ${projectId}, ${environment}, ${keyId}, now() + interval '30 days')
  `;
  await sql`
    INSERT INTO workspace_audit_log (organization_id, actor_id, action, resource_id) VALUES
      (${organizationId}, ${userId}, 'organization.created', ${organizationId}),
      (${organizationId}, ${userId}, 'project.created', ${projectId}),
      (${organizationId}, ${userId}, 'api_key.created', ${keyId}),
      (${organizationId}, ${userId}, 'onboarding.completed', ${attemptId})
  `;
  const metadata: ProjectWriteKeySummary = {
    id: keyId,
    environment,
    label,
    keyHint,
    allowedOrigins,
    createdAt: created.created_at.toISOString(),
    revokedAt: null,
  };
  return {
    replayed: false,
    attemptId,
    organization: { id: organizationId, name: organizationName, role: 'owner' },
    project: { id: projectId, name: projectName, organizationId, environments: [environment] },
    writeKey: { key, metadata },
  };
}

export class PostgresSelfServeStore implements SelfServeStore {
  readonly #sql: Sql;
  constructor(sql: Sql) {
    this.#sql = sql;
  }

  async getMode(): Promise<string> {
    const [row] = await this.#sql<{ mode: string }[]>`SELECT quota.get_self_serve_mode() AS mode`;
    return row?.mode ?? 'off';
  }

  async bootstrap(input: BootstrapInput, limits: SelfServeLimits): Promise<BootstrapResult> {
    const hash = digest(input.idempotencyKey);
    return this.#sql.begin(async (sql) => {
      const [user] = await sql<{ email_verified: boolean }[]>`
        SELECT email_verified FROM console_users WHERE id = ${input.userId} AND disabled_at IS NULL FOR UPDATE
      `;
      if (!user?.email_verified) throw new EmailVerificationRequiredError();
      const previous = await existingAttempt(sql, input.userId, hash);
      if (previous) return previous;
      await enforceLimits(sql, input.userId, limits);
      try {
        return await sql.savepoint((tx) => provision(tx, input, hash));
      } catch (error) {
        // Roll back every provisional row before reading a competing committed result.
        if (error instanceof postgres.PostgresError && error.code === '23505') {
          const winner = await existingAttempt(sql, input.userId, hash);
          if (winner) return winner;
        }
        throw error;
      }
    });
  }
}
