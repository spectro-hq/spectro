import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  ArtifactValidationError,
  BlobChecksumMismatchError,
  BlobNotFoundError,
  BlobStorageError,
  DEFAULT_ARTIFACT_LIMITS,
  STAGING_ID_PATTERN,
  SHA256_HEX_PATTERN,
  createStagingId,
  gunzipWithLimit,
  gzipBytesWithChecksum,
  immutableBlobKey,
  normalizeArtifactPath,
  normalizeDebugId,
  normalizeReleaseVersion,
  sha256Hex,
  stagingBlobKey,
  stagingMetaKey,
  validateSourceMapV3,
  type ArtifactBlobStore,
  type ArtifactLimits,
} from '@spectro/artifacts';
import { z } from 'zod';

import {
  parseMachineTokenAuthorization,
  type MachineRateLimitResult,
  type MachineTokenAuthorizer,
  type MachineTokenScope,
} from './api-tokens.js';
import { sessionToken, type HostedAuthOptions } from './hosted-auth.js';

const PROJECT_ID_PATTERN = /^prj_[A-Za-z0-9_-]{1,120}$/;

export interface ReleaseArtifactMetadata {
  readonly id: string;
  readonly projectId: string;
  readonly releaseVersion: string;
  readonly artifactPath: string;
  readonly debugId: string | null;
  readonly sha256Checksum: string;
  readonly compressedBytes: number;
  readonly uncompressedBytes: number;
  readonly sourceCount: number;
  readonly mappingTokenCount: number;
  readonly status: 'eligible';
  readonly uploadedByTokenId: string | null;
  readonly createdAt: string;
  readonly finalizedAt: string;
}

export interface StagedArtifactManifest {
  readonly stagingId: string;
  readonly projectId: string;
  readonly releaseVersion: string;
  readonly environment: string;
  readonly artifactPath: string;
  readonly debugId: string | null;
  readonly sha256Checksum: string;
  readonly compressedBytes: number;
  readonly uncompressedBytes: number;
  readonly sourceCount: number;
  readonly mappingTokenCount: number;
  readonly tokenId: string;
  readonly stagedAt: string;
  readonly expiresAt: string;
  readonly status?: 'staged' | 'finalized';
  readonly artifact?: ReleaseArtifactMetadata;
}

export interface ArtifactQuotaPrecheckInput {
  readonly projectId: string;
  readonly releaseVersion: string;
  readonly artifactPath: string;
  readonly debugId: string | null;
  readonly sha256Checksum: string;
  readonly additionalCompressedBytes: number;
}

export interface FinalizeArtifactInput {
  readonly projectId: string;
  readonly releaseVersion: string;
  readonly environment: string;
  readonly artifactPath: string;
  readonly debugId: string | null;
  readonly blobKey: string;
  readonly sha256Checksum: string;
  readonly compressedBytes: number;
  readonly uncompressedBytes: number;
  readonly sourceCount: number;
  readonly mappingTokenCount: number;
  readonly tokenId: string;
  readonly limits: Pick<
    ArtifactLimits,
    | 'maxArtifactsPerRelease'
    | 'maxBytesPerRelease'
    | 'maxArtifactsPerProject'
    | 'maxBytesPerProject'
  >;
}

export interface FinalizeArtifactResult {
  readonly outcome: 'created' | 'existing';
  readonly artifact: ReleaseArtifactMetadata;
}

export interface ReleaseArtifactListPage {
  readonly data: readonly ReleaseArtifactMetadata[];
  readonly nextCursor?: string;
}

export interface ReleaseArtifactStore {
  precheckQuota(input: ArtifactQuotaPrecheckInput, limits: ArtifactLimits): Promise<void>;
  finalize(input: FinalizeArtifactInput): Promise<FinalizeArtifactResult>;
  list(input: {
    readonly projectId: string;
    readonly releaseVersion: string;
    readonly limit: number;
    readonly cursor?: string;
  }): Promise<ReleaseArtifactListPage>;
}

export class ArtifactConflictError extends Error {
  readonly code = 'artifact_conflict';

  constructor(message = 'An artifact with this identity already exists with different bytes.') {
    super(message);
    this.name = 'ArtifactConflictError';
  }
}

export class ArtifactQuotaExceededError extends Error {
  readonly code = 'quota_exceeded';

  constructor(message = 'Release artifact quota exceeded.') {
    super(message);
    this.name = 'ArtifactQuotaExceededError';
  }
}

export class ArtifactProjectNotFoundError extends Error {
  constructor() {
    super('Project was not found.');
    this.name = 'ArtifactProjectNotFoundError';
  }
}

const releaseArtifactPathParamsSchema = z
  .object({
    projectId: z.string().regex(PROJECT_ID_PATTERN),
    releaseVersion: z.string().min(1).max(128),
  })
  .strict();

const finalizePathParamsSchema = releaseArtifactPathParamsSchema
  .extend({
    stagingId: z.string().regex(STAGING_ID_PATTERN),
  })
  .strict();

const environmentQuerySchema = z
  .object({
    environment: z.string().trim().min(1).max(64),
  })
  .strict();

const listQuerySchema = z
  .object({
    environment: z.string().trim().min(1).max(64),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z
      .string()
      .regex(/^art_[A-Za-z0-9_-]{1,120}$/)
      .optional(),
  })
  .strict();

const stageJsonBodySchema = z
  .object({
    environment: z.string().trim().min(1).max(64).optional(),
    artifactPath: z.string().min(1).max(1_024),
    debugId: z.string().min(1).max(128).optional(),
    contentEncoding: z.enum(['gzip', 'identity']).default('gzip'),
    contentBase64: z.string().min(1),
    sha256Checksum: z.string().regex(SHA256_HEX_PATTERN).optional(),
  })
  .strict();

const finalizeBodySchema = z
  .object({
    environment: z.string().trim().min(1).max(64).optional(),
    sha256Checksum: z.string().regex(SHA256_HEX_PATTERN).optional(),
  })
  .strict();

const artifactMetadataSchema = z
  .object({
    id: z.string().regex(/^art_[A-Za-z0-9_-]{1,120}$/),
    projectId: z.string().regex(PROJECT_ID_PATTERN),
    releaseVersion: z.string().min(1).max(128),
    artifactPath: z.string().min(1).max(1_024),
    debugId: z.string().min(1).max(128).nullable(),
    sha256Checksum: z.string().regex(SHA256_HEX_PATTERN),
    compressedBytes: z.number().int().positive(),
    uncompressedBytes: z.number().int().positive(),
    sourceCount: z.number().int().nonnegative(),
    mappingTokenCount: z.number().int().nonnegative(),
    status: z.literal('eligible'),
    uploadedByTokenId: z.string().min(1).max(128).nullable(),
    createdAt: z.string().datetime(),
    finalizedAt: z.string().datetime(),
  })
  .strict();

const stagedManifestSchema = z
  .object({
    stagingId: z.string().regex(STAGING_ID_PATTERN),
    projectId: z.string().regex(PROJECT_ID_PATTERN),
    releaseVersion: z.string().min(1).max(128),
    environment: z.string().min(1).max(64),
    artifactPath: z.string().min(1).max(1_024),
    debugId: z.string().min(1).max(128).nullable(),
    sha256Checksum: z.string().regex(SHA256_HEX_PATTERN),
    compressedBytes: z.number().int().positive(),
    uncompressedBytes: z.number().int().positive(),
    sourceCount: z.number().int().nonnegative(),
    mappingTokenCount: z.number().int().nonnegative(),
    tokenId: z.string().min(1).max(128),
    stagedAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
    status: z.enum(['staged', 'finalized']).optional(),
    artifact: artifactMetadataSchema.optional(),
  })
  .strict();

export interface ReleaseArtifactRouteOptions {
  readonly store: ReleaseArtifactStore | undefined;
  readonly blobStore: ArtifactBlobStore | undefined;
  readonly machineTokenAuthorizer: MachineTokenAuthorizer | undefined;
  readonly hostedAuth: HostedAuthOptions | undefined;
  readonly checkRateLimit: (tokenId: string) => MachineRateLimitResult;
  readonly lastUsedTouchIntervalMs: number;
  readonly limits?: Partial<ArtifactLimits>;
  readonly now?: () => number;
}

function headerValue(value: string | readonly string[] | undefined): string | undefined {
  if (typeof value === 'string') return value;
  return undefined;
}

function resolveLimits(overrides?: Partial<ArtifactLimits>): ArtifactLimits {
  return {
    ...DEFAULT_ARTIFACT_LIMITS,
    ...overrides,
  };
}

async function authorizeMachineOnly(
  request: FastifyRequest,
  reply: FastifyReply,
  options: ReleaseArtifactRouteOptions,
  projectId: string,
  environment: string,
  scopes: readonly MachineTokenScope[],
): Promise<{ readonly tokenId: string } | undefined> {
  reply.header('cache-control', 'no-store');
  const authorization = request.headers.authorization;
  if (authorization === undefined) {
    if (request.headers['x-spectro-key'] !== undefined) {
      reply.code(401).send({
        error: {
          code: 'invalid_token',
          message: 'Browser write keys cannot access release artifact upload routes.',
        },
      });
      return undefined;
    }
    if (sessionToken(request) !== undefined) {
      reply.code(403).send({
        error: {
          code: 'forbidden',
          message: 'CI artifact upload requires a releases:write machine token.',
        },
      });
      return undefined;
    }
    reply.code(401).send({
      error: {
        code: 'invalid_token',
        message: 'A releases:write machine token is required.',
      },
    });
    return undefined;
  }

  const token = parseMachineTokenAuthorization(authorization);
  if (token === undefined) {
    reply.code(401).send({
      error: {
        code: 'invalid_token',
        message: 'The machine token is invalid, expired, or revoked.',
      },
    });
    return undefined;
  }
  const authorizer = options.machineTokenAuthorizer;
  if (authorizer === undefined) {
    reply.code(503).send({
      error: {
        code: 'authorization_unavailable',
        message: 'Authorization is temporarily unavailable.',
      },
    });
    return undefined;
  }

  try {
    let authorized: { readonly tokenId: string; readonly lastUsedAt: Date | null } | undefined;
    let sawForbidden = false;
    for (const scope of scopes) {
      // oxlint-disable-next-line no-await-in-loop -- check each accepted scope in order without widening permissions.
      const result = await authorizer.authorize({ token, projectId, environment, scope });
      if (result.status === 'authorized') {
        authorized = { tokenId: result.tokenId, lastUsedAt: result.lastUsedAt };
        break;
      }
      if (result.status === 'unauthorized') {
        reply.code(401).send({
          error: {
            code: 'invalid_token',
            message: 'The machine token is invalid, expired, or revoked.',
          },
        });
        return undefined;
      }
      sawForbidden = true;
    }
    if (authorized === undefined) {
      if (sawForbidden) {
        reply.code(403).send({
          error: { code: 'forbidden', message: 'Access to this project release is denied.' },
        });
      }
      return undefined;
    }
    const rateLimit = options.checkRateLimit(authorized.tokenId);
    if (!rateLimit.allowed) {
      reply.header('retry-after', String(rateLimit.retryAfterSeconds));
      reply.code(429).send({
        error: {
          code: 'rate_limited',
          message: 'Machine token rate limit exceeded. Retry later.',
        },
      });
      return undefined;
    }
    if (
      authorized.lastUsedAt === null ||
      Date.now() - authorized.lastUsedAt.getTime() >= options.lastUsedTouchIntervalMs
    ) {
      void Promise.resolve()
        .then(() => authorizer.touchLastUsed(authorized.tokenId))
        .catch(() => undefined);
    }
    return { tokenId: authorized.tokenId };
  } catch {
    reply.code(503).send({
      error: {
        code: 'authorization_unavailable',
        message: 'Authorization is temporarily unavailable.',
      },
    });
    return undefined;
  }
}

async function authorizeArtifactRead(
  request: FastifyRequest,
  reply: FastifyReply,
  options: ReleaseArtifactRouteOptions,
  projectId: string,
  environment: string,
): Promise<boolean> {
  reply.header('cache-control', 'no-store');
  if (request.headers.authorization !== undefined) {
    const principal = await authorizeMachineOnly(request, reply, options, projectId, environment, [
      'releases:write',
      'telemetry:read',
    ]);
    return principal !== undefined;
  }
  const hostedAuth = options.hostedAuth;
  if (hostedAuth === undefined) {
    reply.code(401).send({
      error: { code: 'unauthorized', message: 'Authentication is required.' },
    });
    return false;
  }
  const token = sessionToken(request);
  if (token === undefined) {
    reply.code(401).send({
      error: { code: 'unauthorized', message: 'Authentication is required.' },
    });
    return false;
  }
  try {
    const principal = await hostedAuth.controlPlane.resolveSession(token);
    if (principal === undefined) {
      reply.code(401).send({
        error: { code: 'unauthorized', message: 'Authentication is required.' },
      });
      return false;
    }
    const authorized = await hostedAuth.controlPlane.authorizeProject({
      sessionToken: token,
      projectId,
      environment,
      action: 'project:read',
    });
    if (authorized !== undefined) return true;
  } catch {
    reply.code(503).send({
      error: {
        code: 'authorization_unavailable',
        message: 'Authorization is temporarily unavailable.',
      },
    });
    return false;
  }
  reply.code(403).send({
    error: { code: 'forbidden', message: 'Access to this project is denied.' },
  });
  return false;
}

function sendArtifactError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof ArtifactValidationError) {
    const status = error.code === 'artifact_too_large' ? 413 : 400;
    return reply.code(status).send({ error: { code: error.code, message: error.message } });
  }
  if (error instanceof ArtifactConflictError) {
    return reply.code(409).send({ error: { code: error.code, message: error.message } });
  }
  if (error instanceof ArtifactQuotaExceededError) {
    return reply.code(409).send({ error: { code: error.code, message: error.message } });
  }
  if (error instanceof ArtifactProjectNotFoundError) {
    return reply.code(404).send({ error: { code: 'not_found', message: error.message } });
  }
  if (error instanceof BlobNotFoundError) {
    return reply.code(404).send({
      error: { code: 'staging_not_found', message: 'Staged artifact was not found or expired.' },
    });
  }
  if (error instanceof BlobChecksumMismatchError) {
    return reply.code(400).send({
      error: { code: 'checksum_mismatch', message: 'Artifact SHA-256 checksum does not match.' },
    });
  }
  if (error instanceof z.ZodError) {
    return reply.code(400).send({
      error: { code: 'invalid_request', message: 'The artifact request is invalid.' },
    });
  }
  if (error instanceof BlobStorageError) {
    return reply.code(503).send({
      error: {
        code: 'artifact_storage_unavailable',
        message: 'Artifact storage is temporarily unavailable.',
      },
    });
  }
  return reply.code(503).send({
    error: {
      code: 'control_plane_unavailable',
      message: 'Release artifact service is temporarily unavailable.',
    },
  });
}

function parseBinaryStageInput(
  request: FastifyRequest,
  limits: ArtifactLimits,
): {
  readonly compressed: Buffer;
  readonly artifactPath: string;
  readonly debugId: string | undefined;
  readonly expectedSha256: string | undefined;
} {
  const rawBody = request.body;
  if (!Buffer.isBuffer(rawBody) || rawBody.byteLength === 0) {
    throw new ArtifactValidationError('invalid_request', 'Gzip source map body is required.');
  }
  if (rawBody.byteLength > limits.maxCompressedBytes) {
    throw new ArtifactValidationError(
      'artifact_too_large',
      `Compressed artifact exceeds the ${limits.maxCompressedBytes}-byte limit.`,
    );
  }
  const artifactPathHeader = headerValue(request.headers['x-spectro-artifact-path']);
  if (artifactPathHeader === undefined) {
    throw new ArtifactValidationError(
      'invalid_artifact_path',
      'X-Spectro-Artifact-Path header is required.',
    );
  }
  const debugIdHeader = headerValue(request.headers['x-spectro-debug-id']);
  const checksumHeader = headerValue(request.headers['x-spectro-checksum-sha256']);
  if (checksumHeader !== undefined && !SHA256_HEX_PATTERN.test(checksumHeader)) {
    throw new ArtifactValidationError(
      'invalid_checksum',
      'X-Spectro-Checksum-Sha256 must be 64 lowercase hex characters.',
    );
  }
  return {
    compressed: rawBody,
    artifactPath: normalizeArtifactPath(artifactPathHeader, limits.maxArtifactPathLength),
    debugId:
      debugIdHeader === undefined
        ? undefined
        : normalizeDebugId(debugIdHeader, limits.maxDebugIdLength),
    expectedSha256: checksumHeader,
  };
}

function parseJsonStageInput(
  body: unknown,
  limits: ArtifactLimits,
): {
  readonly environment: string | undefined;
  readonly compressed: Buffer;
  readonly artifactPath: string;
  readonly debugId: string | undefined;
  readonly expectedSha256: string | undefined;
} {
  const parsed = stageJsonBodySchema.parse(body);
  const rawBytes = Buffer.from(parsed.contentBase64, 'base64');
  if (rawBytes.byteLength === 0) {
    throw new ArtifactValidationError('invalid_request', 'Artifact content must not be empty.');
  }
  const compressed =
    parsed.contentEncoding === 'gzip' ? rawBytes : gzipBytesWithChecksum(rawBytes).compressed;
  if (compressed.byteLength > limits.maxCompressedBytes) {
    throw new ArtifactValidationError(
      'artifact_too_large',
      `Compressed artifact exceeds the ${limits.maxCompressedBytes}-byte limit.`,
    );
  }
  return {
    environment: parsed.environment,
    compressed,
    artifactPath: normalizeArtifactPath(parsed.artifactPath, limits.maxArtifactPathLength),
    debugId:
      parsed.debugId === undefined
        ? undefined
        : normalizeDebugId(parsed.debugId, limits.maxDebugIdLength),
    expectedSha256: parsed.sha256Checksum,
  };
}

export function registerReleaseArtifactRoutes(
  app: FastifyInstance,
  options: ReleaseArtifactRouteOptions,
): void {
  const limits = resolveLimits(options.limits);
  const now = options.now ?? Date.now;
  const maxJsonBodyBytes = Math.ceil(limits.maxCompressedBytes * 1.4) + 16_384;

  void app.register(async (scope) => {
    // Encapsulate binary gzip/octet-stream parsing to artifact upload routes only.
    scope.addContentTypeParser(
      ['application/gzip', 'application/octet-stream'],
      { parseAs: 'buffer', bodyLimit: limits.maxCompressedBytes },
      (_request, body, done) => {
        done(null, body);
      },
    );

    scope.post(
      '/v1/projects/:projectId/releases/:releaseVersion/artifacts/stage',
      { bodyLimit: maxJsonBodyBytes },
      async (request, reply) => {
        reply.header('cache-control', 'no-store');
        const params = releaseArtifactPathParamsSchema.safeParse(request.params);
        if (!params.success) {
          return reply.code(400).send({
            error: { code: 'invalid_request', message: 'The release artifact path is invalid.' },
          });
        }
        let releaseVersion: string;
        try {
          releaseVersion = normalizeReleaseVersion(
            params.data.releaseVersion,
            limits.maxReleaseVersionLength,
          );
        } catch (error) {
          return sendArtifactError(reply, error);
        }

        const contentType = headerValue(request.headers['content-type']) ?? '';
        const isBinary =
          contentType.startsWith('application/gzip') ||
          contentType.startsWith('application/octet-stream');

        let environmentInput: string | undefined = undefined;
        const queryEnv = environmentQuerySchema.safeParse(request.query);
        if (queryEnv.success) environmentInput = queryEnv.data.environment;
        if (!isBinary && environmentInput === undefined) {
          const parsedBodyEnv = z
            .object({ environment: z.string().trim().min(1).max(64) })
            .safeParse(request.body);
          if (parsedBodyEnv.success) environmentInput = parsedBodyEnv.data.environment;
        }
        if (environmentInput === undefined) {
          return reply.code(400).send({
            error: { code: 'invalid_request', message: 'A valid environment is required.' },
          });
        }

        const principal = await authorizeMachineOnly(
          request,
          reply,
          options,
          params.data.projectId,
          environmentInput,
          ['releases:write'],
        );
        if (principal === undefined) return;

        if (options.blobStore === undefined || options.store === undefined) {
          return reply.code(503).send({
            error: {
              code: 'artifact_storage_unavailable',
              message: 'Release artifact storage is not configured.',
            },
          });
        }

        try {
          const parsedInput = isBinary
            ? parseBinaryStageInput(request, limits)
            : parseJsonStageInput(request.body, limits);

          const actualChecksum = sha256Hex(parsedInput.compressed);
          if (
            parsedInput.expectedSha256 !== undefined &&
            actualChecksum !== parsedInput.expectedSha256
          ) {
            return reply.code(400).send({
              error: {
                code: 'checksum_mismatch',
                message: 'Artifact SHA-256 checksum does not match.',
              },
            });
          }

          // Phase 1: all decompression, validation, quota precheck, and blob I/O
          // execute with ZERO open PostgreSQL transaction.
          const decompressed = await gunzipWithLimit(
            parsedInput.compressed,
            limits.maxUncompressedBytes,
          );
          const jsonText = new TextDecoder('utf-8', { fatal: true }).decode(decompressed);
          const validated = validateSourceMapV3(jsonText, limits);

          if (
            parsedInput.debugId !== undefined &&
            validated.debugId !== undefined &&
            parsedInput.debugId !== validated.debugId
          ) {
            throw new ArtifactValidationError(
              'debug_id_mismatch',
              'Header debug ID does not match the source map debugId.',
            );
          }
          const debugId = validated.debugId ?? parsedInput.debugId ?? null;

          await options.store.precheckQuota(
            {
              projectId: params.data.projectId,
              releaseVersion,
              artifactPath: parsedInput.artifactPath,
              debugId,
              sha256Checksum: actualChecksum,
              additionalCompressedBytes: parsedInput.compressed.byteLength,
            },
            limits,
          );

          const stagingId = createStagingId();
          const stagedAtMs = now();
          const expiresAtMs = stagedAtMs + limits.stagingTtlMs;
          const manifest: StagedArtifactManifest = {
            stagingId,
            projectId: params.data.projectId,
            releaseVersion,
            environment: environmentInput,
            artifactPath: parsedInput.artifactPath,
            debugId,
            sha256Checksum: actualChecksum,
            compressedBytes: parsedInput.compressed.byteLength,
            uncompressedBytes: decompressed.byteLength,
            sourceCount: validated.sourceCount,
            mappingTokenCount: validated.mappingTokenCount,
            tokenId: principal.tokenId,
            stagedAt: new Date(stagedAtMs).toISOString(),
            expiresAt: new Date(expiresAtMs).toISOString(),
          };

          const blobKey = stagingBlobKey(stagingId);
          const metaKey = stagingMetaKey(stagingId);
          await options.blobStore.putStaging(blobKey, parsedInput.compressed, actualChecksum);
          await options.blobStore.putStaging(
            metaKey,
            Buffer.from(JSON.stringify(manifest), 'utf8'),
          );

          return reply.code(201).send({
            stagingId: manifest.stagingId,
            projectId: manifest.projectId,
            releaseVersion: manifest.releaseVersion,
            artifactPath: manifest.artifactPath,
            ...(manifest.debugId === null ? {} : { debugId: manifest.debugId }),
            sha256Checksum: manifest.sha256Checksum,
            compressedBytes: manifest.compressedBytes,
            uncompressedBytes: manifest.uncompressedBytes,
            sourceCount: manifest.sourceCount,
            mappingTokenCount: manifest.mappingTokenCount,
            expiresAt: manifest.expiresAt,
          });
        } catch (error) {
          if (error instanceof TypeError && error.message.includes('encoded')) {
            return reply.code(400).send({
              error: { code: 'invalid_source_map', message: 'Source map is not valid UTF-8.' },
            });
          }
          return sendArtifactError(reply, error);
        }
      },
    );

    scope.post(
      '/v1/projects/:projectId/releases/:releaseVersion/artifacts/:stagingId/finalize',
      { bodyLimit: 8_192 },
      async (request, reply) => {
        reply.header('cache-control', 'no-store');
        const params = finalizePathParamsSchema.safeParse(request.params);
        if (!params.success) {
          return reply.code(400).send({
            error: { code: 'invalid_request', message: 'The finalize path is invalid.' },
          });
        }
        let releaseVersion: string;
        try {
          releaseVersion = normalizeReleaseVersion(
            params.data.releaseVersion,
            limits.maxReleaseVersionLength,
          );
        } catch (error) {
          return sendArtifactError(reply, error);
        }

        const bodyParsed = finalizeBodySchema.safeParse(request.body ?? {});
        if (!bodyParsed.success) {
          return reply.code(400).send({
            error: { code: 'invalid_request', message: 'The finalize request body is invalid.' },
          });
        }
        const queryEnv = environmentQuerySchema.safeParse(request.query);
        const environmentInput =
          bodyParsed.data.environment ?? (queryEnv.success ? queryEnv.data.environment : undefined);
        if (environmentInput === undefined) {
          return reply.code(400).send({
            error: { code: 'invalid_request', message: 'A valid environment is required.' },
          });
        }

        const principal = await authorizeMachineOnly(
          request,
          reply,
          options,
          params.data.projectId,
          environmentInput,
          ['releases:write'],
        );
        if (principal === undefined) return;

        if (options.blobStore === undefined || options.store === undefined) {
          return reply.code(503).send({
            error: {
              code: 'artifact_storage_unavailable',
              message: 'Release artifact storage is not configured.',
            },
          });
        }

        const stagedKey = stagingBlobKey(params.data.stagingId);
        const metaKey = stagingMetaKey(params.data.stagingId);
        try {
          const manifestBuffer = await options.blobStore.readStaging(metaKey);
          let manifestJson: unknown;
          try {
            manifestJson = JSON.parse(manifestBuffer.toString('utf8'));
          } catch {
            throw new BlobStorageError('Staged artifact manifest is corrupted.');
          }
          const manifest = stagedManifestSchema.parse(manifestJson);

          if (
            manifest.projectId !== params.data.projectId ||
            manifest.releaseVersion !== releaseVersion ||
            manifest.environment !== environmentInput
          ) {
            return reply.code(403).send({
              error: {
                code: 'forbidden',
                message:
                  'Staged artifact does not belong to this project, release, and environment.',
              },
            });
          }
          if (new Date(manifest.expiresAt).getTime() <= now()) {
            await Promise.all([
              options.blobStore.deleteStaging(stagedKey).catch(() => undefined),
              options.blobStore.deleteStaging(metaKey).catch(() => undefined),
            ]);
            throw new BlobNotFoundError('Staged artifact has expired.');
          }
          if (
            bodyParsed.data.sha256Checksum !== undefined &&
            bodyParsed.data.sha256Checksum !== manifest.sha256Checksum
          ) {
            throw new BlobChecksumMismatchError();
          }

          // Promote content-addressed immutable blob OUTSIDE the PostgreSQL transaction
          // unless this staging ID already recorded successful promotion & finalization.
          const targetBlobKey = immutableBlobKey(manifest.projectId, manifest.sha256Checksum);
          const alreadyFinalized = manifest.status === 'finalized';
          if (!alreadyFinalized) {
            await options.blobStore.promoteToImmutable(
              stagedKey,
              targetBlobKey,
              manifest.sha256Checksum,
            );
          }

          // Phase 2: short PostgreSQL transaction inserts/finalizes eligible metadata
          // (idempotent when the exact same identity & checksum are already committed).
          const finalized = await options.store.finalize({
            projectId: manifest.projectId,
            releaseVersion: manifest.releaseVersion,
            environment: manifest.environment,
            artifactPath: manifest.artifactPath,
            debugId: manifest.debugId,
            blobKey: targetBlobKey,
            sha256Checksum: manifest.sha256Checksum,
            compressedBytes: manifest.compressedBytes,
            uncompressedBytes: manifest.uncompressedBytes,
            sourceCount: manifest.sourceCount,
            mappingTokenCount: manifest.mappingTokenCount,
            tokenId: principal.tokenId,
            limits,
          });

          // Retain a tiny bounded finalized receipt at metaKey until expiresAt so
          // retries after a lost HTTP 201 response still return 200 { artifact },
          // while reclaiming the large compressed .map.gz staging blob immediately.
          if (!alreadyFinalized) {
            const finalizedReceipt: StagedArtifactManifest = {
              stagingId: manifest.stagingId,
              projectId: manifest.projectId,
              releaseVersion: manifest.releaseVersion,
              environment: manifest.environment,
              artifactPath: manifest.artifactPath,
              debugId: manifest.debugId,
              sha256Checksum: manifest.sha256Checksum,
              compressedBytes: manifest.compressedBytes,
              uncompressedBytes: manifest.uncompressedBytes,
              sourceCount: manifest.sourceCount,
              mappingTokenCount: manifest.mappingTokenCount,
              tokenId: manifest.tokenId,
              stagedAt: manifest.stagedAt,
              expiresAt: manifest.expiresAt,
              status: 'finalized',
              artifact: finalized.artifact,
            };
            await options.blobStore
              .putStaging(metaKey, Buffer.from(JSON.stringify(finalizedReceipt), 'utf8'))
              .catch(() => undefined);
            await options.blobStore.deleteStaging(stagedKey).catch(() => undefined);
          }

          return reply
            .code(alreadyFinalized || finalized.outcome === 'existing' ? 200 : 201)
            .send({ artifact: finalized.artifact });
        } catch (error) {
          return sendArtifactError(reply, error);
        }
      },
    );

    scope.get(
      '/v1/projects/:projectId/releases/:releaseVersion/artifacts',
      async (request, reply) => {
        reply.header('cache-control', 'no-store');
        const params = releaseArtifactPathParamsSchema.safeParse(request.params);
        const query = listQuerySchema.safeParse(request.query);
        if (!params.success || !query.success) {
          return reply.code(400).send({
            error: { code: 'invalid_request', message: 'The artifact list request is invalid.' },
          });
        }
        let releaseVersion: string;
        try {
          releaseVersion = normalizeReleaseVersion(
            params.data.releaseVersion,
            limits.maxReleaseVersionLength,
          );
        } catch (error) {
          return sendArtifactError(reply, error);
        }
        if (
          !(await authorizeArtifactRead(
            request,
            reply,
            options,
            params.data.projectId,
            query.data.environment,
          ))
        ) {
          return;
        }
        if (options.store === undefined) {
          return reply.code(503).send({
            error: {
              code: 'control_plane_unavailable',
              message: 'Release artifact store is not configured.',
            },
          });
        }
        try {
          return await options.store.list({
            projectId: params.data.projectId,
            releaseVersion,
            limit: query.data.limit,
            ...(query.data.cursor === undefined ? {} : { cursor: query.data.cursor }),
          });
        } catch (error) {
          return sendArtifactError(reply, error);
        }
      },
    );
  });
}
