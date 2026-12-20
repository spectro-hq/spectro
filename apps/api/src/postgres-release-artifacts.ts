import { createArtifactId, type ArtifactLimits } from '@spectro/artifacts';
import type { Sql, TransactionSql } from 'postgres';

import {
  ArtifactConflictError,
  ArtifactProjectNotFoundError,
  ArtifactQuotaExceededError,
  type ArtifactQuotaPrecheckInput,
  type FinalizeArtifactInput,
  type FinalizeArtifactResult,
  type ReleaseArtifactListPage,
  type ReleaseArtifactMetadata,
  type ReleaseArtifactStore,
} from './release-artifacts.js';

interface ArtifactRow {
  readonly id: string;
  readonly project_id: string;
  readonly release_version: string;
  readonly artifact_path: string;
  readonly debug_id: string | null;
  readonly sha256_checksum: string;
  readonly compressed_bytes: string | number;
  readonly uncompressed_bytes: string | number;
  readonly source_count: number;
  readonly mapping_token_count: number;
  readonly uploaded_by_token_id: string | null;
  readonly created_at: Date;
  readonly finalized_at: Date;
}

interface QuotaRow {
  readonly project_count: number;
  readonly project_bytes: string | number;
  readonly release_count: number;
  readonly release_bytes: string | number;
}

function toMetadata(row: ArtifactRow): ReleaseArtifactMetadata {
  return {
    id: row.id,
    projectId: row.project_id,
    releaseVersion: row.release_version,
    artifactPath: row.artifact_path,
    debugId: row.debug_id,
    sha256Checksum: row.sha256_checksum.trim(),
    compressedBytes: Number(row.compressed_bytes),
    uncompressedBytes: Number(row.uncompressed_bytes),
    sourceCount: row.source_count,
    mappingTokenCount: row.mapping_token_count,
    status: 'eligible',
    uploadedByTokenId: row.uploaded_by_token_id,
    createdAt: row.created_at.toISOString(),
    finalizedAt: row.finalized_at.toISOString(),
  };
}

function checkQuota(
  counts: QuotaRow,
  additionalBytes: number,
  limits: Pick<
    ArtifactLimits,
    | 'maxArtifactsPerRelease'
    | 'maxBytesPerRelease'
    | 'maxArtifactsPerProject'
    | 'maxBytesPerProject'
  >,
): void {
  const projectCount = Number(counts.project_count);
  const projectBytes = Number(counts.project_bytes);
  const releaseCount = Number(counts.release_count);
  const releaseBytes = Number(counts.release_bytes);

  if (releaseCount + 1 > limits.maxArtifactsPerRelease) {
    throw new ArtifactQuotaExceededError('Release artifact count quota exceeded.');
  }
  if (releaseBytes + additionalBytes > limits.maxBytesPerRelease) {
    throw new ArtifactQuotaExceededError('Release artifact byte quota exceeded.');
  }
  if (projectCount + 1 > limits.maxArtifactsPerProject) {
    throw new ArtifactQuotaExceededError('Project artifact count quota exceeded.');
  }
  if (projectBytes + additionalBytes > limits.maxBytesPerProject) {
    throw new ArtifactQuotaExceededError('Project artifact byte quota exceeded.');
  }
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === '23505'
  );
}

function matchesExactly(
  existing: ArtifactRow,
  input: Pick<
    FinalizeArtifactInput,
    'releaseVersion' | 'artifactPath' | 'debugId' | 'sha256Checksum'
  >,
): boolean {
  return (
    existing.release_version === input.releaseVersion &&
    existing.artifact_path === input.artifactPath &&
    existing.debug_id === input.debugId &&
    existing.sha256_checksum.trim() === input.sha256Checksum
  );
}

async function lockProjectQuota(sql: TransactionSql, projectId: string): Promise<void> {
  await sql`
    SELECT pg_advisory_xact_lock(
      hashtext('spectro_release_artifact_quota'),
      hashtext(${projectId})
    )
  `;
}

export interface PostgresReleaseArtifactStoreOptions {
  /**
   * Optional hook invoked inside the finalization transaction immediately after
   * the row is inserted and before commit. Intended solely for integration tests
   * verifying MVCC visibility races across concurrent processor reads.
   */
  readonly beforeFinalizeCommit?: (artifact: ReleaseArtifactMetadata) => Promise<void>;
}

export class PostgresReleaseArtifactStore implements ReleaseArtifactStore {
  readonly #sql: Sql;
  readonly #beforeFinalizeCommit:
    | ((artifact: ReleaseArtifactMetadata) => Promise<void>)
    | undefined;

  constructor(sql: Sql, options: PostgresReleaseArtifactStoreOptions = {}) {
    this.#sql = sql;
    this.#beforeFinalizeCommit = options.beforeFinalizeCommit;
  }

  async precheckQuota(input: ArtifactQuotaPrecheckInput, limits: ArtifactLimits): Promise<void> {
    const existingByPath = await this.#sql<ArtifactRow[]>`
      SELECT id, project_id, release_version, artifact_path, debug_id, sha256_checksum,
        compressed_bytes, uncompressed_bytes, source_count, mapping_token_count,
        uploaded_by_token_id, created_at, finalized_at
      FROM release_artifacts
      WHERE project_id = ${input.projectId}
        AND release_version = ${input.releaseVersion}
        AND artifact_path = ${input.artifactPath}
        AND status = 'eligible'
    `;
    const existingByDebugId =
      input.debugId === null
        ? []
        : await this.#sql<ArtifactRow[]>`
            SELECT id, project_id, release_version, artifact_path, debug_id, sha256_checksum,
              compressed_bytes, uncompressed_bytes, source_count, mapping_token_count,
              uploaded_by_token_id, created_at, finalized_at
            FROM release_artifacts
            WHERE project_id = ${input.projectId}
              AND debug_id = ${input.debugId}
              AND status = 'eligible'
          `;
    const conflicts = [...existingByPath, ...existingByDebugId];
    if (conflicts.length > 0) {
      const uniqueIds = new Set(conflicts.map((row) => row.id));
      const first = conflicts[0];
      if (uniqueIds.size === 1 && first !== undefined && matchesExactly(first, input)) {
        // Already committed identically; skip net-new quota check so idempotent
        // stage -> finalize retries succeed even at exact quota capacity.
        return;
      }
      throw new ArtifactConflictError();
    }

    const [counts] = await this.#sql<QuotaRow[]>`
      SELECT
        count(*)::int AS project_count,
        coalesce(sum(compressed_bytes), 0)::bigint AS project_bytes,
        count(*) FILTER (WHERE release_version = ${input.releaseVersion})::int AS release_count,
        coalesce(sum(compressed_bytes) FILTER (WHERE release_version = ${input.releaseVersion}), 0)::bigint AS release_bytes
      FROM release_artifacts
      WHERE project_id = ${input.projectId}
        AND status = 'eligible'
    `;
    if (counts !== undefined) {
      checkQuota(counts, input.additionalCompressedBytes, limits);
    }
  }

  async finalize(input: FinalizeArtifactInput): Promise<FinalizeArtifactResult> {
    const artifactId = createArtifactId();
    try {
      return await this.#sql.begin('isolation level read committed', async (sql) => {
        await lockProjectQuota(sql, input.projectId);

        const [project] = await sql<{ readonly organization_id: string }[]>`
          SELECT organization_id FROM projects WHERE id = ${input.projectId}
        `;
        if (project === undefined) {
          throw new ArtifactProjectNotFoundError();
        }

        await sql`
          INSERT INTO releases (
            project_id, organization_id, release_version, environment, created_by_token_id, created_at
          ) VALUES (
            ${input.projectId}, ${project.organization_id}, ${input.releaseVersion},
            ${input.environment}, ${input.tokenId}, clock_timestamp()
          )
          ON CONFLICT (project_id, release_version) DO NOTHING
        `;

        const existingByPath = await sql<ArtifactRow[]>`
          SELECT id, project_id, release_version, artifact_path, debug_id, sha256_checksum,
            compressed_bytes, uncompressed_bytes, source_count, mapping_token_count,
            uploaded_by_token_id, created_at, finalized_at
          FROM release_artifacts
          WHERE project_id = ${input.projectId}
            AND release_version = ${input.releaseVersion}
            AND artifact_path = ${input.artifactPath}
            AND status = 'eligible'
        `;
        const existingByDebugId =
          input.debugId === null
            ? []
            : await sql<ArtifactRow[]>`
                SELECT id, project_id, release_version, artifact_path, debug_id, sha256_checksum,
                  compressed_bytes, uncompressed_bytes, source_count, mapping_token_count,
                  uploaded_by_token_id, created_at, finalized_at
                FROM release_artifacts
                WHERE project_id = ${input.projectId}
                  AND debug_id = ${input.debugId}
                  AND status = 'eligible'
              `;

        const conflicts = [...existingByPath, ...existingByDebugId];
        if (conflicts.length > 0) {
          const uniqueIds = new Set(conflicts.map((row) => row.id));
          const first = conflicts[0];
          if (uniqueIds.size === 1 && first !== undefined && matchesExactly(first, input)) {
            return { outcome: 'existing', artifact: toMetadata(first) };
          }
          throw new ArtifactConflictError();
        }

        const [counts] = await sql<QuotaRow[]>`
          SELECT
            count(*)::int AS project_count,
            coalesce(sum(compressed_bytes), 0)::bigint AS project_bytes,
            count(*) FILTER (WHERE release_version = ${input.releaseVersion})::int AS release_count,
            coalesce(sum(compressed_bytes) FILTER (WHERE release_version = ${input.releaseVersion}), 0)::bigint AS release_bytes
          FROM release_artifacts
          WHERE project_id = ${input.projectId}
            AND status = 'eligible'
        `;
        if (counts !== undefined) {
          checkQuota(counts, input.compressedBytes, input.limits);
        }

        const [inserted] = await sql<ArtifactRow[]>`
          INSERT INTO release_artifacts (
            id, project_id, release_version, debug_id, artifact_path, blob_key,
            sha256_checksum, compressed_bytes, uncompressed_bytes, source_count,
            mapping_token_count, status, uploaded_by_token_id, created_at, finalized_at
          ) VALUES (
            ${artifactId}, ${input.projectId}, ${input.releaseVersion}, ${input.debugId},
            ${input.artifactPath}, ${input.blobKey}, ${input.sha256Checksum},
            ${input.compressedBytes}, ${input.uncompressedBytes}, ${input.sourceCount},
            ${input.mappingTokenCount}, 'eligible', ${input.tokenId},
            clock_timestamp(), clock_timestamp()
          )
          RETURNING id, project_id, release_version, artifact_path, debug_id, sha256_checksum,
            compressed_bytes, uncompressed_bytes, source_count, mapping_token_count,
            uploaded_by_token_id, created_at, finalized_at
        `;
        if (inserted === undefined) {
          throw new Error('Failed to insert release artifact metadata.');
        }

        await sql`
          INSERT INTO workspace_audit_log (
            organization_id, actor_id, actor_token_id, action, resource_id
          ) VALUES (
            ${project.organization_id}, NULL, ${input.tokenId},
            'release_artifact.finalized', ${artifactId}
          )
        `;

        const artifact = toMetadata(inserted);
        if (this.#beforeFinalizeCommit !== undefined) {
          await this.#beforeFinalizeCommit(artifact);
        }
        return { outcome: 'created', artifact };
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ArtifactConflictError();
      }
      throw error;
    }
  }

  async list(input: {
    readonly projectId: string;
    readonly releaseVersion: string;
    readonly limit: number;
    readonly cursor?: string;
  }): Promise<ReleaseArtifactListPage> {
    const rows = await this.#sql<ArtifactRow[]>`
      SELECT id, project_id, release_version, artifact_path, debug_id, sha256_checksum,
        compressed_bytes, uncompressed_bytes, source_count, mapping_token_count,
        uploaded_by_token_id, created_at, finalized_at
      FROM release_artifacts
      WHERE project_id = ${input.projectId}
        AND release_version = ${input.releaseVersion}
        AND status = 'eligible'
        AND id > ${input.cursor ?? ''}
      ORDER BY id ASC
      LIMIT ${input.limit + 1}
    `;
    const slice = rows.slice(0, input.limit);
    const last = slice.at(-1);
    return {
      data: slice.map(toMetadata),
      ...(rows.length > input.limit && last !== undefined ? { nextCursor: last.id } : {}),
    };
  }
}
