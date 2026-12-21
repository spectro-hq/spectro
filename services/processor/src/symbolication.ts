import {
  DEFAULT_ARTIFACT_LIMITS,
  SourceMapCache,
  artifactPathFromFrameFilename,
  gunzipWithLimit,
  mapStackFrame,
  parseSourceMapV3,
  type ArtifactBlobStore,
  type SourceMapCacheOptions,
  type SourceMapIndex,
  type SymbolicatedStackFrame,
} from '@spectro/artifacts';
import type { SpectroEvent, StackFrame } from '@spectro/protocol';
import type { Sql } from 'postgres';

import {
  createErrorFingerprint,
  createSymbolicatedErrorFingerprint,
  selectGroupingFrameIndices,
} from './fingerprint.js';

export type SymbolicationStatus =
  | 'symbolicated'
  | 'partial'
  | 'missing_artifact'
  | 'not_applicable';

export type FingerprintVersion = 1 | 2;

export interface EventSymbolicationMetadata {
  readonly status: SymbolicationStatus;
  readonly artifactId?: string;
  readonly frames?: readonly SymbolicatedStackFrame[];
}

export interface SymbolicationDecision {
  readonly eventId: string;
  readonly projectId: string;
  readonly selectedArtifactId: string | null;
  readonly symbolicationStatus: SymbolicationStatus;
  readonly fingerprintVersion: FingerprintVersion;
  readonly errorFingerprint: string;
  readonly decidedAt?: string;
}

export interface EligibleArtifactRecord {
  readonly id: string;
  readonly projectId: string;
  readonly releaseVersion: string;
  readonly artifactPath: string;
  readonly debugId: string | null;
  readonly blobKey: string;
  readonly sha256Checksum: string;
}

export interface ArtifactLookupCriteria {
  readonly projectId: string;
  readonly releaseVersion?: string;
  readonly debugIds: readonly string[];
  readonly artifactPaths: readonly string[];
}

export interface CleanupDecisionsOptions {
  readonly olderThanDays: number;
  readonly maxDelete: number;
}

export interface SymbolicationDecisionStore {
  getDecision(eventId: string): Promise<SymbolicationDecision | undefined>;
  listEligibleArtifacts(
    criteria: ArtifactLookupCriteria,
  ): Promise<readonly EligibleArtifactRecord[]>;
  getArtifactById(
    projectId: string,
    artifactId: string,
  ): Promise<EligibleArtifactRecord | undefined>;
  freezeDecision(decision: SymbolicationDecision): Promise<SymbolicationDecision>;
  cleanupExpiredDecisions(options: CleanupDecisionsOptions): Promise<number>;
}

export class SymbolicationProjectMismatchError extends Error {
  constructor() {
    super('Symbolication decision project does not match the event project.');
    this.name = 'SymbolicationProjectMismatchError';
  }
}

export class FrozenArtifactMissingError extends Error {
  constructor(artifactId: string) {
    super(`Frozen eligible artifact ${artifactId} could not be loaded.`);
    this.name = 'FrozenArtifactMissingError';
  }
}

interface DecisionRow {
  readonly event_id: string;
  readonly project_id: string;
  readonly selected_artifact_id: string | null;
  readonly symbolication_status: SymbolicationStatus;
  readonly fingerprint_version: number;
  readonly error_fingerprint: string;
  readonly decided_at: Date;
}

interface ArtifactRecordRow {
  readonly id: string;
  readonly project_id: string;
  readonly release_version: string;
  readonly artifact_path: string;
  readonly debug_id: string | null;
  readonly blob_key: string;
  readonly sha256_checksum: string;
}

function toDecision(row: DecisionRow): SymbolicationDecision {
  return {
    eventId: row.event_id,
    projectId: row.project_id,
    selectedArtifactId: row.selected_artifact_id,
    symbolicationStatus: row.symbolication_status,
    fingerprintVersion: row.fingerprint_version === 2 ? 2 : 1,
    errorFingerprint: row.error_fingerprint,
    decidedAt: row.decided_at.toISOString(),
  };
}

function toArtifactRecord(row: ArtifactRecordRow): EligibleArtifactRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    releaseVersion: row.release_version,
    artifactPath: row.artifact_path,
    debugId: row.debug_id,
    blobKey: row.blob_key,
    sha256Checksum: row.sha256_checksum.trim(),
  };
}

export class PostgresSymbolicationStore implements SymbolicationDecisionStore {
  readonly #sql: Sql;

  constructor(sql: Sql) {
    this.#sql = sql;
  }

  async getDecision(eventId: string): Promise<SymbolicationDecision | undefined> {
    const [row] = await this.#sql<DecisionRow[]>`
      SELECT event_id, project_id, selected_artifact_id, symbolication_status,
        fingerprint_version, error_fingerprint, decided_at
      FROM error_symbolication_decisions
      WHERE event_id = ${eventId}
    `;
    return row === undefined ? undefined : toDecision(row);
  }

  async listEligibleArtifacts(
    criteria: ArtifactLookupCriteria,
  ): Promise<readonly EligibleArtifactRecord[]> {
    const debugIds = [...new Set(criteria.debugIds)];
    const artifactPaths = [...new Set(criteria.artifactPaths)];
    if (
      debugIds.length === 0 &&
      (criteria.releaseVersion === undefined || artifactPaths.length === 0)
    ) {
      return [];
    }

    const byDebugId =
      debugIds.length === 0
        ? []
        : await this.#sql<ArtifactRecordRow[]>`
            SELECT id, project_id, release_version, artifact_path, debug_id, blob_key, sha256_checksum
            FROM release_artifacts
            WHERE project_id = ${criteria.projectId}
              AND status = 'eligible'
              AND debug_id IN ${this.#sql(debugIds)}
            ORDER BY id ASC
          `;

    const byPath =
      criteria.releaseVersion === undefined || artifactPaths.length === 0
        ? []
        : await this.#sql<ArtifactRecordRow[]>`
            SELECT id, project_id, release_version, artifact_path, debug_id, blob_key, sha256_checksum
            FROM release_artifacts
            WHERE project_id = ${criteria.projectId}
              AND release_version = ${criteria.releaseVersion}
              AND status = 'eligible'
              AND artifact_path IN ${this.#sql(artifactPaths)}
            ORDER BY id ASC
          `;

    const deduped = new Map<string, EligibleArtifactRecord>();
    for (const row of [...byDebugId, ...byPath]) {
      deduped.set(row.id, toArtifactRecord(row));
    }
    return [...deduped.values()];
  }

  async getArtifactById(
    projectId: string,
    artifactId: string,
  ): Promise<EligibleArtifactRecord | undefined> {
    const [row] = await this.#sql<ArtifactRecordRow[]>`
      SELECT id, project_id, release_version, artifact_path, debug_id, blob_key, sha256_checksum
      FROM release_artifacts
      WHERE project_id = ${projectId}
        AND id = ${artifactId}
        AND status = 'eligible'
    `;
    return row === undefined ? undefined : toArtifactRecord(row);
  }

  async freezeDecision(decision: SymbolicationDecision): Promise<SymbolicationDecision> {
    return this.#sql.begin('isolation level read committed', async (sql) => {
      const [inserted] = await sql<DecisionRow[]>`
        INSERT INTO error_symbolication_decisions (
          event_id, project_id, selected_artifact_id, symbolication_status,
          fingerprint_version, error_fingerprint, decided_at
        ) VALUES (
          ${decision.eventId}, ${decision.projectId}, ${decision.selectedArtifactId},
          ${decision.symbolicationStatus}, ${decision.fingerprintVersion},
          ${decision.errorFingerprint}, clock_timestamp()
        )
        ON CONFLICT (event_id) DO NOTHING
        RETURNING event_id, project_id, selected_artifact_id, symbolication_status,
          fingerprint_version, error_fingerprint, decided_at
      `;
      if (inserted !== undefined) {
        return toDecision(inserted);
      }

      const [existing] = await sql<DecisionRow[]>`
        SELECT event_id, project_id, selected_artifact_id, symbolication_status,
          fingerprint_version, error_fingerprint, decided_at
        FROM error_symbolication_decisions
        WHERE event_id = ${decision.eventId}
      `;
      if (existing === undefined) {
        throw new Error('Failed to load conflicting symbolication decision.');
      }
      if (existing.project_id !== decision.projectId) {
        throw new SymbolicationProjectMismatchError();
      }
      return toDecision(existing);
    });
  }

  async cleanupExpiredDecisions(options: CleanupDecisionsOptions): Promise<number> {
    if (
      !Number.isInteger(options.olderThanDays) ||
      options.olderThanDays < DEFAULT_ARTIFACT_LIMITS.minDecisionRetentionDays
    ) {
      throw new Error(
        `Decision retention horizon must be at least ${DEFAULT_ARTIFACT_LIMITS.minDecisionRetentionDays} days.`,
      );
    }
    if (!Number.isInteger(options.maxDelete) || options.maxDelete < 1) {
      throw new Error('Cleanup maxDelete must be a positive integer.');
    }

    const deleted = await this.#sql<{ readonly event_id: string }[]>`
      DELETE FROM error_symbolication_decisions
      WHERE event_id IN (
        SELECT event_id
        FROM error_symbolication_decisions
        WHERE decided_at < now() - make_interval(days => ${options.olderThanDays})
        ORDER BY decided_at ASC
        LIMIT ${options.maxDelete}
      )
      RETURNING event_id
    `;
    return deleted.length;
  }
}

export interface SymbolicationOutcome {
  readonly errorFingerprint: string;
  readonly fingerprintVersion: FingerprintVersion;
  readonly symbolication: EventSymbolicationMetadata;
}

export interface SymbolicationServiceOptions {
  readonly store: SymbolicationDecisionStore;
  readonly blobStore: ArtifactBlobStore;
  readonly cacheOptions?: SourceMapCacheOptions;
  readonly maxUncompressedBytes?: number;
}

function compareByIdAscending(a: EligibleArtifactRecord, b: EligibleArtifactRecord): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Deterministic candidate selection:
 * 1. Exact debug ID match first (ascending artifact ID tie-break).
 * 2. Normalized (release_version, artifact_path) match matching the first
 *    grouping frame path with an uploaded artifact (ascending artifact ID tie-break).
 */
export function selectCandidateArtifact(
  candidates: readonly EligibleArtifactRecord[],
  input: {
    readonly releaseVersion?: string;
    readonly debugIds: readonly string[];
    readonly orderedFramePaths: readonly string[];
  },
): EligibleArtifactRecord | undefined {
  if (candidates.length === 0) return undefined;

  if (input.debugIds.length > 0) {
    const debugIdSet = new Set(input.debugIds.map((id) => id.toLowerCase()));
    const byDebug = candidates
      .filter((item) => item.debugId !== null && debugIdSet.has(item.debugId.toLowerCase()))
      // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 lib target predates toSorted.
      .sort(compareByIdAscending);
    if (byDebug[0] !== undefined) return byDebug[0];
  }

  if (input.releaseVersion !== undefined) {
    for (const path of input.orderedFramePaths) {
      const byPath = candidates
        .filter(
          (item) => item.releaseVersion === input.releaseVersion && item.artifactPath === path,
        )
        // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 lib target predates toSorted.
        .sort(compareByIdAscending);
      if (byPath[0] !== undefined) return byPath[0];
    }
  }

  return undefined;
}

function decisionsMatch(a: SymbolicationDecision, b: SymbolicationDecision): boolean {
  return (
    a.projectId === b.projectId &&
    a.selectedArtifactId === b.selectedArtifactId &&
    a.symbolicationStatus === b.symbolicationStatus &&
    a.fingerprintVersion === b.fingerprintVersion &&
    a.errorFingerprint === b.errorFingerprint
  );
}

function mapBoundedFrames(
  artifact: EligibleArtifactRecord,
  index: SourceMapIndex,
  frames: readonly StackFrame[],
): readonly SymbolicatedStackFrame[] {
  const bounded = frames.slice(0, DEFAULT_ARTIFACT_LIMITS.maxFramesPerEvent);
  return bounded.map((frame) => {
    const framePath = artifactPathFromFrameFilename(frame.filename);
    if (framePath !== artifact.artifactPath) {
      return {
        ...(frame.inApp === undefined ? {} : { inApp: frame.inApp }),
        mapped: false,
      };
    }
    return mapStackFrame(index, frame);
  });
}

export class SymbolicationService {
  readonly #store: SymbolicationDecisionStore;
  readonly #blobStore: ArtifactBlobStore;
  readonly #cache: SourceMapCache;
  readonly #maxUncompressedBytes: number;

  constructor(options: SymbolicationServiceOptions) {
    this.#store = options.store;
    this.#blobStore = options.blobStore;
    this.#cache = new SourceMapCache(options.cacheOptions);
    this.#maxUncompressedBytes =
      options.maxUncompressedBytes ?? DEFAULT_ARTIFACT_LIMITS.maxUncompressedBytes;
  }

  clearCache(): void {
    this.#cache.clear();
  }

  get cacheSize(): number {
    return this.#cache.size;
  }

  async #loadSourceMap(artifact: EligibleArtifactRecord): Promise<SourceMapIndex> {
    const cached = this.#cache.get(artifact.projectId, artifact.id, artifact.sha256Checksum);
    if (cached !== undefined) return cached;

    const compressed = await this.#blobStore.readImmutable(
      artifact.blobKey,
      artifact.sha256Checksum,
    );
    const decompressed = await gunzipWithLimit(compressed, this.#maxUncompressedBytes);
    const jsonText = new TextDecoder('utf-8', { fatal: true }).decode(decompressed);
    const index = parseSourceMapV3(jsonText);
    this.#cache.set(artifact.projectId, artifact.id, artifact.sha256Checksum, index);
    return index;
  }

  async #reconstructFromFrozen(
    decision: SymbolicationDecision,
    projectId: string,
    frames: readonly StackFrame[],
  ): Promise<SymbolicationOutcome> {
    if (decision.projectId !== projectId) {
      throw new SymbolicationProjectMismatchError();
    }
    if (decision.selectedArtifactId === null) {
      return {
        errorFingerprint: decision.errorFingerprint,
        fingerprintVersion: decision.fingerprintVersion,
        symbolication: {
          status: decision.symbolicationStatus,
        },
      };
    }

    const artifact = await this.#store.getArtifactById(projectId, decision.selectedArtifactId);
    if (artifact === undefined) {
      throw new FrozenArtifactMissingError(decision.selectedArtifactId);
    }
    const index = await this.#loadSourceMap(artifact);
    const mappedFrames = mapBoundedFrames(artifact, index, frames);
    return {
      errorFingerprint: decision.errorFingerprint,
      fingerprintVersion: decision.fingerprintVersion,
      symbolication: {
        status: decision.symbolicationStatus,
        artifactId: decision.selectedArtifactId,
        frames: mappedFrames,
      },
    };
  }

  async symbolicate(event: SpectroEvent<'error'>): Promise<SymbolicationOutcome> {
    const projectId = event.context.project.id;
    const frames = (event.payload.stack ?? []).slice(0, DEFAULT_ARTIFACT_LIMITS.maxFramesPerEvent);

    // Step 1: unconditionally honor an already frozen decision for this event_id.
    const existing = await this.#store.getDecision(event.id);
    if (existing !== undefined) {
      return this.#reconstructFromFrozen(existing, projectId, frames);
    }

    // Step 2: compute candidate decision outside any PostgreSQL transaction.
    let candidate: SymbolicationDecision;
    let candidateFrames: readonly SymbolicatedStackFrame[] | undefined;

    if (frames.length === 0) {
      candidate = {
        eventId: event.id,
        projectId,
        selectedArtifactId: null,
        symbolicationStatus: 'not_applicable',
        fingerprintVersion: 1,
        errorFingerprint: createErrorFingerprint(event.payload),
      };
    } else {
      const releaseVersion = event.context.release?.version;
      const groupingIndices = selectGroupingFrameIndices(frames);
      const orderedFramePaths: string[] = [];
      for (const index of groupingIndices) {
        const path = artifactPathFromFrameFilename(frames[index]?.filename);
        if (path !== undefined && !orderedFramePaths.includes(path)) {
          orderedFramePaths.push(path);
        }
      }
      for (const frame of frames) {
        const path = artifactPathFromFrameFilename(frame.filename);
        if (path !== undefined && !orderedFramePaths.includes(path)) {
          orderedFramePaths.push(path);
        }
      }

      const eligible = await this.#store.listEligibleArtifacts({
        projectId,
        ...(releaseVersion === undefined ? {} : { releaseVersion }),
        debugIds: [],
        artifactPaths: orderedFramePaths,
      });

      const selected = selectCandidateArtifact(eligible, {
        ...(releaseVersion === undefined ? {} : { releaseVersion }),
        debugIds: [],
        orderedFramePaths,
      });

      if (selected === undefined) {
        candidate = {
          eventId: event.id,
          projectId,
          selectedArtifactId: null,
          symbolicationStatus: 'missing_artifact',
          fingerprintVersion: 1,
          errorFingerprint: createErrorFingerprint(event.payload),
        };
      } else {
        const index = await this.#loadSourceMap(selected);
        const mappedFrames = mapBoundedFrames(selected, index, frames);
        const allGroupingMapped =
          groupingIndices.length > 0 &&
          groupingIndices.every((frameIdx) => mappedFrames[frameIdx]?.mapped === true);

        candidateFrames = mappedFrames;
        if (allGroupingMapped) {
          candidate = {
            eventId: event.id,
            projectId,
            selectedArtifactId: selected.id,
            symbolicationStatus: 'symbolicated',
            fingerprintVersion: 2,
            errorFingerprint: createSymbolicatedErrorFingerprint(event.payload, mappedFrames),
          };
        } else {
          candidate = {
            eventId: event.id,
            projectId,
            selectedArtifactId: selected.id,
            symbolicationStatus: 'partial',
            fingerprintVersion: 1,
            errorFingerprint: createErrorFingerprint(event.payload),
          };
        }
      }
    }

    // Step 3: freeze decision BEFORE ClickHouse append. On race conflict, discard
    // local candidate and reconstruct from the committed winning decision.
    const frozen = await this.#store.freezeDecision(candidate);
    if (!decisionsMatch(candidate, frozen)) {
      return this.#reconstructFromFrozen(frozen, projectId, frames);
    }

    return {
      errorFingerprint: frozen.errorFingerprint,
      fingerprintVersion: frozen.fingerprintVersion,
      symbolication: {
        status: frozen.symbolicationStatus,
        ...(frozen.selectedArtifactId === null ? {} : { artifactId: frozen.selectedArtifactId }),
        ...(candidateFrames === undefined ? {} : { frames: candidateFrames }),
      },
    };
  }
}
