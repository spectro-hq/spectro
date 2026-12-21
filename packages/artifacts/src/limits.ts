import { randomBytes } from 'node:crypto';

export const MAX_SOURCE_MAP_COORDINATE = 10_000_000;
export const MAX_ORIGINAL_FILENAME_LENGTH = 2_048;
export const MAX_ORIGINAL_FUNCTION_LENGTH = 512;
export const MAX_SOURCE_ROOT_LENGTH = 1_024;

export const DEFAULT_ARTIFACT_LIMITS = {
  maxCompressedBytes: 10 * 1024 * 1024, // 10 MiB
  maxUncompressedBytes: 50 * 1024 * 1024, // 50 MiB
  maxSourceCount: 5_000,
  maxMappingTokenCount: 500_000,
  maxSectionCount: 1_000,
  maxArtifactPathLength: 1_024,
  maxDebugIdLength: 128,
  maxReleaseVersionLength: 128,
  maxFramesPerEvent: 50,
  maxArtifactsPerRelease: 100,
  maxBytesPerRelease: 100 * 1024 * 1024, // 100 MiB compressed
  maxArtifactsPerProject: 500,
  maxBytesPerProject: 250 * 1024 * 1024, // 250 MiB compressed
  stagingTtlMs: 60 * 60 * 1_000, // 1 hour
  minDecisionRetentionDays: 7,
} as const;

export type ArtifactLimits = {
  readonly maxCompressedBytes: number;
  readonly maxUncompressedBytes: number;
  readonly maxSourceCount: number;
  readonly maxMappingTokenCount: number;
  readonly maxSectionCount: number;
  readonly maxArtifactPathLength: number;
  readonly maxDebugIdLength: number;
  readonly maxReleaseVersionLength: number;
  readonly maxArtifactsPerRelease: number;
  readonly maxBytesPerRelease: number;
  readonly maxArtifactsPerProject: number;
  readonly maxBytesPerProject: number;
  readonly stagingTtlMs: number;
};

export const ARTIFACT_ID_PATTERN = /^art_[A-Za-z0-9_-]{1,120}$/;
export const STAGING_ID_PATTERN = /^stg_[A-Za-z0-9_-]{1,120}$/;
export const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
export const DEBUG_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$|^[0-9a-f]{16,128}$/;

export class ArtifactValidationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ArtifactValidationError';
    this.code = code;
  }
}

export function createArtifactId(): string {
  return `art_${randomBytes(16).toString('base64url')}`;
}

export function createStagingId(): string {
  return `stg_${randomBytes(16).toString('base64url')}`;
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function normalizeReleaseVersion(
  raw: string,
  maxLength: number = DEFAULT_ARTIFACT_LIMITS.maxReleaseVersionLength,
): string {
  if (
    raw.length === 0 ||
    raw.length > maxLength ||
    raw.trim() !== raw ||
    hasControlCharacters(raw)
  ) {
    throw new ArtifactValidationError(
      'invalid_release_version',
      'Release version must be a trimmed non-empty string within the length limit.',
    );
  }
  return raw;
}

export function normalizeDebugId(
  raw: string,
  maxLength: number = DEFAULT_ARTIFACT_LIMITS.maxDebugIdLength,
): string {
  if (raw.length === 0 || raw.length > maxLength || raw.trim() !== raw) {
    throw new ArtifactValidationError(
      'invalid_debug_id',
      'Debug ID must be a trimmed hexadecimal identifier or UUID.',
    );
  }
  const normalized = raw.toLowerCase();
  if (!DEBUG_ID_PATTERN.test(normalized)) {
    throw new ArtifactValidationError(
      'invalid_debug_id',
      'Debug ID must be a valid UUID or hexadecimal string.',
    );
  }
  return normalized;
}

export function normalizeArtifactPath(
  raw: string,
  maxLength: number = DEFAULT_ARTIFACT_LIMITS.maxArtifactPathLength,
): string {
  if (
    raw.length === 0 ||
    raw.length > maxLength ||
    raw.trim() !== raw ||
    hasControlCharacters(raw) ||
    raw.includes('\\') ||
    raw.includes('?') ||
    raw.includes('#') ||
    raw.includes('://')
  ) {
    throw new ArtifactValidationError(
      'invalid_artifact_path',
      'Artifact path must be a normalized POSIX path without query, fragment, scheme, or backslashes.',
    );
  }

  const withLeadingSlash = raw.startsWith('/') ? raw : `/${raw}`;
  if (withLeadingSlash.length > maxLength || withLeadingSlash.includes('//')) {
    throw new ArtifactValidationError(
      'invalid_artifact_path',
      'Artifact path must not contain empty segments or exceed length limits.',
    );
  }
  const segments = withLeadingSlash.slice(1).split('/');
  if (
    segments.length === 0 ||
    segments.some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    throw new ArtifactValidationError(
      'invalid_artifact_path',
      'Artifact path must not contain traversal or empty segments.',
    );
  }
  return withLeadingSlash;
}

/**
 * Extracts a normalized artifact path from a runtime stack frame filename URL or path.
 * Returns undefined when the filename cannot safely map to a local artifact path.
 */
export function artifactPathFromFrameFilename(filename: string | undefined): string | undefined {
  if (filename === undefined || filename.length === 0) return undefined;
  let candidate = filename.trim();
  const queryOrFragment = candidate.search(/[?#]/u);
  if (queryOrFragment !== -1) candidate = candidate.slice(0, queryOrFragment);

  if (candidate.includes('://')) {
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
      candidate = parsed.pathname;
    } catch {
      return undefined;
    }
  }
  if (candidate.startsWith('./')) candidate = candidate.slice(2);
  try {
    return normalizeArtifactPath(candidate);
  } catch {
    return undefined;
  }
}

export function immutableBlobKey(projectId: string, sha256Checksum: string): string {
  if (!/^prj_[A-Za-z0-9_-]{1,120}$/.test(projectId)) {
    throw new ArtifactValidationError('invalid_project_id', 'Project ID is invalid.');
  }
  if (!SHA256_HEX_PATTERN.test(sha256Checksum)) {
    throw new ArtifactValidationError(
      'invalid_checksum',
      'SHA-256 checksum must be 64 lowercase hex characters.',
    );
  }
  return `artifacts/${projectId}/${sha256Checksum}.map.gz`;
}

export function stagingBlobKey(stagingId: string): string {
  if (!STAGING_ID_PATTERN.test(stagingId)) {
    throw new ArtifactValidationError('invalid_staging_id', 'Staging ID is invalid.');
  }
  return `staging/${stagingId}.map.gz`;
}

export function stagingMetaKey(stagingId: string): string {
  if (!STAGING_ID_PATTERN.test(stagingId)) {
    throw new ArtifactValidationError('invalid_staging_id', 'Staging ID is invalid.');
  }
  return `staging/${stagingId}.meta.json`;
}
