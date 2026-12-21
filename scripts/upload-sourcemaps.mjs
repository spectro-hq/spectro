#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_FILES_DEFAULT = 200;

function printError(code, message, details = undefined) {
  const payload = {
    ok: false,
    error: { code, message, ...(details === undefined ? {} : { details }) },
  };
  process.stderr.write(`${JSON.stringify(payload)}\n`);
}

function parseArgs(argv) {
  const options = {
    apiUrl: process.env.SPECTRO_API_URL ?? '',
    project: process.env.SPECTRO_PROJECT_ID ?? '',
    environment: process.env.SPECTRO_ENVIRONMENT ?? '',
    release: process.env.SPECTRO_RELEASE ?? '',
    urlPrefix: '/',
    dryRun: false,
    help: false,
    dir: undefined,
    files: [],
    timeoutMs: DEFAULT_TIMEOUT_MS,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--api-url') {
      options.apiUrl = argv[++index] ?? '';
    } else if (arg === '--project') {
      options.project = argv[++index] ?? '';
    } else if (arg === '--environment') {
      options.environment = argv[++index] ?? '';
    } else if (arg === '--release') {
      options.release = argv[++index] ?? '';
    } else if (arg === '--dir') {
      options.dir = argv[++index] ?? '';
    } else if (arg === '--url-prefix') {
      options.urlPrefix = argv[++index] ?? '/';
    } else if (arg === '--timeout-ms') {
      options.timeoutMs = Number(argv[++index] ?? DEFAULT_TIMEOUT_MS);
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      options.files.push(arg);
    }
  }
  return options;
}

function collectMapFiles(targetDir, baseDir, collected = []) {
  const entries = readdirSync(targetDir, { withFileTypes: true });
  for (const entry of entries) {
    if (collected.length >= MAX_FILES_DEFAULT) {
      throw new Error(`Too many source map files (limit ${MAX_FILES_DEFAULT}).`);
    }
    const fullPath = join(targetDir, entry.name);
    if (entry.isDirectory()) {
      collectMapFiles(fullPath, baseDir, collected);
    } else if (entry.isFile() && entry.name.endsWith('.map')) {
      const rel = relative(baseDir, fullPath).split(sep).join(posix.sep);
      collected.push({ fullPath, relativePath: rel });
    }
  }
  return collected;
}

export function normalizeArtifactPath(urlPrefix, relativeMapPath) {
  const withoutMapExt = relativeMapPath.endsWith('.map')
    ? relativeMapPath.slice(0, -4)
    : relativeMapPath;
  const cleanedPrefix = urlPrefix.trim().replaceAll('\\', '/').replace(/\/+$/gu, '');
  const cleanedRel = withoutMapExt.trim().replaceAll('\\', '/').replace(/^\/+/gu, '');
  const combined = cleanedPrefix.length === 0 ? `/${cleanedRel}` : `${cleanedPrefix}/${cleanedRel}`;
  const withSlash = combined.startsWith('/') ? combined : `/${combined}`;
  if (
    withSlash.includes('?') ||
    withSlash.includes('#') ||
    withSlash.includes('//') ||
    withSlash.split('/').some((seg) => seg === '..' || seg === '.')
  ) {
    throw new Error(`Invalid normalized artifact path: ${withSlash}`);
  }
  return withSlash;
}

function extractSourceMapMeta(rawText, filePath) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error(`Invalid JSON in source map: ${filePath}`);
  }
  if (!parsed || typeof parsed !== 'object' || parsed.version !== 3) {
    throw new Error(`Source map must be Revision 3 (version: 3): ${filePath}`);
  }
  const hasSections = Array.isArray(parsed.sections);
  if (!hasSections) {
    if (
      !Array.isArray(parsed.sources) ||
      !Array.isArray(parsed.names) ||
      typeof parsed.mappings !== 'string'
    ) {
      throw new Error(
        `Source map is missing required v3 fields (sources, names, mappings): ${filePath}`,
      );
    }
  }
  const rawDebugId = parsed.debugId ?? parsed.debug_id;
  let debugId;
  if (rawDebugId !== undefined) {
    if (typeof rawDebugId !== 'string') {
      throw new Error(`Invalid debugId in source map: ${filePath}`);
    }
    debugId = rawDebugId.trim().toLowerCase();
  }
  return { debugId };
}

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

async function readJsonSafe(response) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return { rawStatus: response.status };
  }
}

export async function runUploadCli(
  argv = process.argv.slice(2),
  env = process.env,
  fetchImpl = fetch,
) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    printError(
      'invalid_arguments',
      error instanceof Error ? error.message : 'Invalid CLI arguments.',
    );
    return 2;
  }

  if (options.help) {
    process.stdout.write(
      [
        'Usage: node scripts/upload-sourcemaps.mjs [options] [file.map ...]',
        '',
        'Options:',
        '  --api-url <url>          Product API base URL (or SPECTRO_API_URL)',
        '  --project <prj_...>      Project ID (or SPECTRO_PROJECT_ID)',
        '  --environment <env>      Environment name (or SPECTRO_ENVIRONMENT)',
        '  --release <version>      Release version (or SPECTRO_RELEASE)',
        '  --dir <path>             Directory to scan recursively for *.map files',
        '  --url-prefix <prefix>    URL path prefix for artifact paths (default: /)',
        '  --dry-run                Validate and print planned uploads without sending',
        '  --timeout-ms <ms>        Per-request timeout in ms (default: 30000)',
        '',
        'Environment:',
        '  SPECTRO_API_TOKEN        Machine token with releases:write scope (never logged)',
        '',
      ].join('\n'),
    );
    return 0;
  }

  if (!options.apiUrl || !options.project || !options.environment || !options.release) {
    printError(
      'missing_arguments',
      '--api-url, --project, --environment, and --release are required.',
    );
    return 2;
  }
  const token = env.SPECTRO_API_TOKEN;
  if (!options.dryRun && (!token || !token.startsWith('spk_'))) {
    printError(
      'missing_token',
      'SPECTRO_API_TOKEN environment variable with a releases:write spk_ token is required.',
    );
    return 2;
  }

  const files = [];
  try {
    if (options.dir !== undefined) {
      const resolvedDir = resolve(options.dir);
      if (!statSync(resolvedDir).isDirectory()) {
        throw new Error(`Not a directory: ${options.dir}`);
      }
      collectMapFiles(resolvedDir, resolvedDir, files);
    }
    for (const file of options.files) {
      const resolvedFile = resolve(file);
      const stat = statSync(resolvedFile);
      if (!stat.isFile()) {
        throw new Error(`Not a file: ${file}`);
      }
      const relativePath = file.replaceAll('\\', '/').replace(/^\.\//u, '');
      files.push({ fullPath: resolvedFile, relativePath });
    }
  } catch (error) {
    printError(
      'file_error',
      error instanceof Error ? error.message : 'Failed to locate source map files.',
    );
    return 1;
  }

  if (files.length === 0) {
    printError('no_files', 'No .map files found to upload.');
    return 1;
  }

  const baseUrl = options.apiUrl.replace(/\/+$/u, '');
  const encodedProject = encodeURIComponent(options.project);
  const encodedRelease = encodeURIComponent(options.release);
  const encodedEnv = encodeURIComponent(options.environment);
  const results = [];

  for (const file of files) {
    let prepared;
    try {
      const rawBuffer = readFileSync(file.fullPath);
      const rawText = rawBuffer.toString('utf8');
      const meta = extractSourceMapMeta(rawText, file.fullPath);
      const artifactPath = normalizeArtifactPath(options.urlPrefix, file.relativePath);
      const compressed = gzipSync(rawBuffer);
      const checksum = sha256Hex(compressed);
      prepared = { artifactPath, debugId: meta.debugId, compressed, checksum };
    } catch (error) {
      printError(
        'invalid_source_map',
        error instanceof Error ? error.message : 'Source map validation failed.',
      );
      return 1;
    }

    if (options.dryRun) {
      results.push({
        artifactPath: prepared.artifactPath,
        ...(prepared.debugId === undefined ? {} : { debugId: prepared.debugId }),
        sha256Checksum: prepared.checksum,
        compressedBytes: prepared.compressed.byteLength,
        dryRun: true,
      });
      continue;
    }

    const stageUrl = `${baseUrl}/v1/projects/${encodedProject}/releases/${encodedRelease}/artifacts/stage?environment=${encodedEnv}`;
    const stageHeaders = {
      authorization: `Bearer ${token}`,
      'content-type': 'application/gzip',
      'x-spectro-artifact-path': prepared.artifactPath,
      'x-spectro-checksum-sha256': prepared.checksum,
      ...(prepared.debugId === undefined ? {} : { 'x-spectro-debug-id': prepared.debugId }),
    };

    let stageResponse;
    try {
      // oxlint-disable-next-line no-await-in-loop -- sequential two-phase uploads keep CI memory and API rate bounded.
      stageResponse = await fetchImpl(stageUrl, {
        method: 'POST',
        headers: stageHeaders,
        body: prepared.compressed,
        signal: AbortSignal.timeout(options.timeoutMs),
      });
    } catch {
      printError('upload_failed', `Staging request failed for ${prepared.artifactPath}.`);
      return 1;
    }
    // oxlint-disable-next-line no-await-in-loop -- parse response before finalize phase.
    const stageBody = await readJsonSafe(stageResponse);
    if (!stageResponse.ok) {
      printError(
        stageBody?.error?.code ?? 'stage_failed',
        stageBody?.error?.message ?? `Staging failed with HTTP ${stageResponse.status}.`,
        { artifactPath: prepared.artifactPath, status: stageResponse.status },
      );
      return 1;
    }

    const stagingId = stageBody.stagingId;
    if (typeof stagingId !== 'string' || stagingId.length === 0) {
      printError('stage_failed', 'Staging response did not include a stagingId.');
      return 1;
    }

    const finalizeUrl = `${baseUrl}/v1/projects/${encodedProject}/releases/${encodedRelease}/artifacts/${encodeURIComponent(stagingId)}/finalize`;
    let finalizeResponse;
    try {
      // oxlint-disable-next-line no-await-in-loop -- finalize must follow its completed stage request.
      finalizeResponse = await fetchImpl(finalizeUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          environment: options.environment,
          sha256Checksum: prepared.checksum,
        }),
        signal: AbortSignal.timeout(options.timeoutMs),
      });
    } catch {
      printError('finalize_failed', `Finalize request failed for ${prepared.artifactPath}.`);
      return 1;
    }
    // oxlint-disable-next-line no-await-in-loop -- collect each finalized artifact metadata.
    const finalizeBody = await readJsonSafe(finalizeResponse);
    if (!finalizeResponse.ok) {
      printError(
        finalizeBody?.error?.code ?? 'finalize_failed',
        finalizeBody?.error?.message ?? `Finalize failed with HTTP ${finalizeResponse.status}.`,
        { artifactPath: prepared.artifactPath, status: finalizeResponse.status },
      );
      return 1;
    }

    results.push({
      artifactPath: prepared.artifactPath,
      id: finalizeBody.artifact?.id,
      status: finalizeBody.artifact?.status,
      outcome: finalizeResponse.status === 201 ? 'created' : 'existing',
      sha256Checksum: prepared.checksum,
    });
  }

  process.stdout.write(
    `${JSON.stringify({ ok: true, count: results.length, artifacts: results })}\n`,
  );
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const code = await runUploadCli();
  process.exitCode = code;
}
