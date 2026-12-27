import { createHash, randomBytes } from 'node:crypto';

import type { Sql, TransactionSql } from 'postgres';

import {
  ApiTokenAccessDeniedError,
  ApiTokenNotFoundError,
  ApiTokenRequestError,
  machineTokenScopes,
  type ApiTokenScopeInput,
  type ApiTokenStore,
  type ApiTokenSummary,
  type CreatedApiToken,
  type MachineTokenAuthorization,
  type MachineTokenAuthorizer,
  type MachineTokenScope,
} from './api-tokens.js';
import { organizationRoleAllows, type OrganizationRole } from './organization-permissions.js';
import type { WorkspacePage } from './workspaces.js';

interface ApiTokenRow {
  readonly id: string;
  readonly organization_id: string;
  readonly label: string;
  readonly token_hint: string;
  readonly scopes: readonly MachineTokenScope[];
  readonly created_by: string;
  readonly created_at: Date;
  readonly expires_at: Date;
  readonly revoked_at: Date | null;
  readonly last_used_at: Date | null;
}

interface AuthorizationRow {
  readonly id: string;
  readonly last_used_at: Date | null;
  readonly scope_allowed: boolean;
  readonly resource_allowed: boolean;
  readonly project_allowed: boolean;
  readonly environment_allowed: boolean;
  readonly project_allowlist_valid: boolean;
  readonly environment_allowlist_valid: boolean;
}

function summarize(
  row: ApiTokenRow,
  projectIds: readonly string[],
  environments: readonly string[],
): ApiTokenSummary {
  return {
    id: row.id,
    organizationId: row.organization_id,
    label: row.label,
    tokenHint: row.token_hint,
    scopes: row.scopes,
    projectIds,
    environments,
    createdBy: row.created_by,
    createdAt: row.created_at.toISOString(),
    expiresAt: row.expires_at.toISOString(),
    revokedAt: row.revoked_at?.toISOString() ?? null,
    lastUsedAt: row.last_used_at?.toISOString() ?? null,
  };
}

function page<T extends { readonly id: string }>(
  rows: readonly T[],
  limit: number,
): WorkspacePage<T> {
  const data = rows.slice(0, limit);
  const last = data.at(-1);
  return { data, ...(rows.length > limit && last ? { nextCursor: last.id } : {}) };
}

function tokenHash(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

async function requireTokenAdmin(
  sql: TransactionSql,
  input: ApiTokenScopeInput,
  lockOrganization = false,
): Promise<void> {
  if (lockOrganization) {
    await sql`SELECT id FROM organizations WHERE id = ${input.organizationId} FOR UPDATE`;
  }
  const [membership] = await sql<{ readonly role: OrganizationRole }[]>`
    SELECT membership.role
    FROM organization_memberships AS membership
    JOIN console_users AS person ON person.id = membership.user_id
    WHERE membership.organization_id = ${input.organizationId}
      AND person.id = ${input.userId}
      AND person.disabled_at IS NULL
    FOR SHARE OF membership, person
  `;
  if (membership === undefined || !organizationRoleAllows(membership.role, 'token:manage')) {
    throw new ApiTokenAccessDeniedError();
  }
}

function validDistinctItems(items: readonly string[], pattern: RegExp): boolean {
  return new Set(items).size === items.length && items.every((item) => pattern.test(item));
}

export class PostgresApiTokenStore implements ApiTokenStore, MachineTokenAuthorizer {
  readonly #sql: Sql;

  // The API server owns the shared control-plane pool.
  constructor(sql: Sql) {
    this.#sql = sql;
  }

  async list(
    input: ApiTokenScopeInput & {
      readonly limit: number;
      readonly cursor?: string | undefined;
    },
  ): Promise<WorkspacePage<ApiTokenSummary>> {
    return this.#sql.begin(async (sql) => {
      await requireTokenAdmin(sql, input);
      const rows = await sql<
        (ApiTokenRow & {
          readonly project_ids: readonly string[];
          readonly environments: readonly string[];
        })[]
      >`
        SELECT token.id, token.organization_id, token.label, token.token_hint, token.scopes,
          token.created_by, token.created_at, token.expires_at, token.revoked_at,
          token.last_used_at,
          ARRAY(
            SELECT allowed.project_id FROM api_token_projects AS allowed
            WHERE allowed.token_id = token.id ORDER BY allowed.project_id
          ) AS project_ids,
          ARRAY(
            SELECT allowed.environment FROM api_token_environments AS allowed
            WHERE allowed.token_id = token.id ORDER BY allowed.environment
          ) AS environments
        FROM api_tokens AS token
        WHERE token.organization_id = ${input.organizationId}
          AND token.id > ${input.cursor ?? ''}
        ORDER BY token.id
        LIMIT ${input.limit + 1}
      `;
      return page(
        rows.map((row) => summarize(row, row.project_ids, row.environments)),
        input.limit,
      );
    });
  }

  async create(
    input: ApiTokenScopeInput & {
      readonly label: string;
      readonly scopes: readonly MachineTokenScope[];
      readonly projectIds: readonly string[];
      readonly environments: readonly string[];
      readonly expiresInDays?: number;
      readonly expiresAt?: Date;
    },
  ): Promise<CreatedApiToken> {
    const label = input.label.trim();
    if (
      label.length === 0 ||
      label.length > 120 ||
      input.scopes.length < 1 ||
      input.scopes.length > 2 ||
      new Set(input.scopes).size !== input.scopes.length ||
      input.scopes.some((scope) => !machineTokenScopes.includes(scope)) ||
      !validDistinctItems(input.projectIds, /^prj_[A-Za-z0-9_-]{1,120}$/) ||
      !validDistinctItems(input.environments, /^.{1,64}$/s) ||
      input.environments.some((environment) => environment.trim() !== environment) ||
      (input.expiresInDays !== undefined &&
        (!Number.isInteger(input.expiresInDays) ||
          input.expiresInDays < 1 ||
          input.expiresInDays > 365)) ||
      (input.expiresAt !== undefined && !Number.isFinite(input.expiresAt.getTime())) ||
      (input.expiresInDays !== undefined && input.expiresAt !== undefined)
    ) {
      throw new ApiTokenRequestError();
    }
    const expiresInDays = input.expiresInDays ?? null;
    const expiresAt = input.expiresAt ?? null;
    if (expiresInDays === null && expiresAt === null) throw new ApiTokenRequestError();

    const id = `tok_${randomBytes(16).toString('base64url')}`;
    const token = `spk_${randomBytes(32).toString('base64url')}`;
    const tokenHint = `${token.slice(0, 12)}…${token.slice(-4)}`;
    return this.#sql.begin(async (sql) => {
      await requireTokenAdmin(sql, input, true);

      if (input.projectIds.length > 0) {
        const projects = await sql<{ readonly id: string }[]>`
          SELECT id FROM projects
          WHERE organization_id = ${input.organizationId}
            AND id IN ${sql(input.projectIds)}
        `;
        if (projects.length !== input.projectIds.length) {
          throw new ApiTokenRequestError('Every project must belong to the organization.');
        }
      }

      if (input.environments.length > 0) {
        const environments =
          input.projectIds.length === 0
            ? await sql<{ readonly name: string }[]>`
                SELECT DISTINCT environment.name
                FROM project_environments AS environment
                JOIN projects AS project ON project.id = environment.project_id
                WHERE project.organization_id = ${input.organizationId}
                  AND environment.name IN ${sql(input.environments)}
              `
            : await sql<{ readonly name: string }[]>`
                SELECT DISTINCT environment.name
                FROM project_environments AS environment
                WHERE environment.project_id IN ${sql(input.projectIds)}
                  AND environment.name IN ${sql(input.environments)}
              `;
        if (environments.length !== input.environments.length) {
          throw new ApiTokenRequestError(
            'Every environment must exist in an allowed organization project.',
          );
        }
      }

      const [row] = await sql<ApiTokenRow[]>`
        WITH expiration AS (
          SELECT CASE
            WHEN ${expiresInDays}::integer IS NULL THEN ${expiresAt}::timestamptz
            ELSE now() + make_interval(days => ${expiresInDays})
          END AS value
        )
        INSERT INTO api_tokens (
          id, organization_id, label, verifier, token_hint, scopes,
          created_by, expires_at
        )
        SELECT ${id}, ${input.organizationId}, ${label}, ${tokenHash(token)}, ${tokenHint},
          ${sql.array([...input.scopes])}::text[], ${input.userId}, expiration.value
        FROM expiration
        WHERE expiration.value >= now() + interval '1 day'
          AND expiration.value <= now() + interval '365 days'
        RETURNING id, organization_id, label, token_hint, scopes, created_by,
          created_at, expires_at, revoked_at, last_used_at
      `;
      if (row === undefined) throw new ApiTokenRequestError('Token lifetime must be 1–365 days.');
      if (input.projectIds.length > 0) {
        await sql`
          INSERT INTO api_token_projects ${sql(
            input.projectIds.map((projectId) => ({
              token_id: id,
              organization_id: input.organizationId,
              project_id: projectId,
            })),
          )}
        `;
      }
      if (input.environments.length > 0) {
        await sql`
          INSERT INTO api_token_environments ${sql(
            input.environments.map((environment) => ({ token_id: id, environment })),
          )}
        `;
      }
      await sql`
        INSERT INTO workspace_audit_log (
          organization_id, actor_id, action, resource_id, api_token_scopes
        ) VALUES (
          ${input.organizationId}, ${input.userId}, 'api_token.created', ${id},
          ${sql.array([...input.scopes])}::text[]
        )
      `;
      return { token, metadata: summarize(row, input.projectIds, input.environments) };
    });
  }

  async revoke(input: ApiTokenScopeInput & { readonly tokenId: string }): Promise<void> {
    await this.#sql.begin(async (sql) => {
      await requireTokenAdmin(sql, input, true);
      const [revoked] = await sql<{ readonly scopes: readonly MachineTokenScope[] }[]>`
        UPDATE api_tokens SET revoked_at = now()
        WHERE id = ${input.tokenId}
          AND organization_id = ${input.organizationId}
          AND revoked_at IS NULL
        RETURNING scopes
      `;
      if (revoked === undefined) {
        const [existing] = await sql<{ readonly id: string }[]>`
          SELECT id FROM api_tokens
          WHERE id = ${input.tokenId} AND organization_id = ${input.organizationId}
        `;
        if (existing === undefined) throw new ApiTokenNotFoundError();
        return;
      }
      await sql`
        INSERT INTO workspace_audit_log (
          organization_id, actor_id, action, resource_id, api_token_scopes
        ) VALUES (
          ${input.organizationId}, ${input.userId}, 'api_token.revoked', ${input.tokenId},
          ${sql.array([...revoked.scopes])}::text[]
        )
      `;
    });
  }

  async authorize(input: {
    readonly token: string;
    readonly projectId: string;
    readonly environment: string;
    readonly scope: MachineTokenScope;
  }): Promise<MachineTokenAuthorization> {
    if (!/^spk_[A-Za-z0-9_-]{43}$/.test(input.token)) return { status: 'unauthorized' };
    const [row] = await this.#sql<AuthorizationRow[]>`
      SELECT token.id, token.last_used_at,
        (token.scopes @> ARRAY[${input.scope}]::text[]) AS scope_allowed,
        EXISTS (
          SELECT 1 FROM projects AS project
          JOIN project_environments AS environment ON environment.project_id = project.id
          WHERE project.id = ${input.projectId}
            AND environment.name = ${input.environment}
            AND project.organization_id = token.organization_id
        ) AS resource_allowed,
        (
          NOT EXISTS (SELECT 1 FROM api_token_projects AS allowed WHERE allowed.token_id = token.id)
          OR EXISTS (
            SELECT 1 FROM api_token_projects AS allowed
            WHERE allowed.token_id = token.id AND allowed.project_id = ${input.projectId}
          )
        ) AS project_allowed,
        (
          NOT EXISTS (
            SELECT 1 FROM api_token_environments AS allowed WHERE allowed.token_id = token.id
          )
          OR EXISTS (
            SELECT 1 FROM api_token_environments AS allowed
            WHERE allowed.token_id = token.id AND allowed.environment = ${input.environment}
          )
        ) AS environment_allowed,
        NOT EXISTS (
          SELECT 1 FROM api_token_projects AS allowed
          LEFT JOIN projects AS project
            ON project.id = allowed.project_id
            AND project.organization_id = token.organization_id
          WHERE allowed.token_id = token.id AND project.id IS NULL
        ) AS project_allowlist_valid,
        NOT EXISTS (
          SELECT 1 FROM api_token_environments AS allowed
          WHERE allowed.token_id = token.id
            AND NOT EXISTS (
              SELECT 1 FROM project_environments AS environment
              JOIN projects AS project ON project.id = environment.project_id
              WHERE environment.name = allowed.environment
                AND project.organization_id = token.organization_id
                AND (
                  NOT EXISTS (
                    SELECT 1 FROM api_token_projects AS restriction
                    WHERE restriction.token_id = token.id
                  )
                  OR EXISTS (
                    SELECT 1 FROM api_token_projects AS restriction
                    WHERE restriction.token_id = token.id
                      AND restriction.project_id = project.id
                  )
                )
            )
        ) AS environment_allowlist_valid
      FROM api_tokens AS token
      WHERE token.verifier = ${tokenHash(input.token)}
        AND token.revoked_at IS NULL
        AND token.expires_at > now()
    `;
    if (row === undefined) return { status: 'unauthorized' };
    if (
      !row.scope_allowed ||
      !row.resource_allowed ||
      !row.project_allowed ||
      !row.environment_allowed ||
      !row.project_allowlist_valid ||
      !row.environment_allowlist_valid
    ) {
      return { status: 'forbidden' };
    }
    return { status: 'authorized', tokenId: row.id, lastUsedAt: row.last_used_at };
  }

  async authorizeProject(input: {
    readonly token: string;
    readonly projectId: string;
    readonly scope: MachineTokenScope;
  }): Promise<MachineTokenAuthorization> {
    if (!/^spk_[A-Za-z0-9_-]{43}$/.test(input.token)) return { status: 'unauthorized' };
    const [row] = await this.#sql<
      {
        readonly id: string;
        readonly last_used_at: Date | null;
        readonly scope_allowed: boolean;
        readonly resource_allowed: boolean;
        readonly project_allowed: boolean;
        readonly environment_unrestricted: boolean;
        readonly project_allowlist_valid: boolean;
      }[]
    >`
      SELECT token.id, token.last_used_at,
        (token.scopes @> ARRAY[${input.scope}]::text[]) AS scope_allowed,
        EXISTS (
          SELECT 1 FROM projects AS project
          WHERE project.id = ${input.projectId}
            AND project.organization_id = token.organization_id
        ) AS resource_allowed,
        (
          NOT EXISTS (SELECT 1 FROM api_token_projects AS allowed WHERE allowed.token_id = token.id)
          OR EXISTS (
            SELECT 1 FROM api_token_projects AS allowed
            WHERE allowed.token_id = token.id AND allowed.project_id = ${input.projectId}
          )
        ) AS project_allowed,
        NOT EXISTS (
          SELECT 1 FROM api_token_environments AS allowed WHERE allowed.token_id = token.id
        ) AS environment_unrestricted,
        NOT EXISTS (
          SELECT 1 FROM api_token_projects AS allowed
          LEFT JOIN projects AS project
            ON project.id = allowed.project_id
            AND project.organization_id = token.organization_id
          WHERE allowed.token_id = token.id AND project.id IS NULL
        ) AS project_allowlist_valid
      FROM api_tokens AS token
      WHERE token.verifier = ${tokenHash(input.token)}
        AND token.revoked_at IS NULL
        AND token.expires_at > now()
    `;
    if (row === undefined) return { status: 'unauthorized' };
    if (
      !row.scope_allowed ||
      !row.resource_allowed ||
      !row.project_allowed ||
      !row.environment_unrestricted ||
      !row.project_allowlist_valid
    ) {
      return { status: 'forbidden' };
    }
    return { status: 'authorized', tokenId: row.id, lastUsedAt: row.last_used_at };
  }

  async touchLastUsed(tokenId: string): Promise<void> {
    await this.#sql`
      UPDATE api_tokens SET last_used_at = now()
      WHERE id = ${tokenId}
        AND revoked_at IS NULL
        AND expires_at > now()
        AND (last_used_at IS NULL OR last_used_at < now() - interval '5 minutes')
    `;
  }
}
