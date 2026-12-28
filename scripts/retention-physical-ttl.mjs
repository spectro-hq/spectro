#!/usr/bin/env node
/**
 * Default-off physical TTL operator CLI (ADR-067 PR 8, Gate C4).
 *
 * Status: Draft — Gate C4 open; requires explicit owner and privacy/legal
 * sign-off before live traffic or physical deletion. This script is a
 * standalone opt-in operator tool: it is never imported or invoked by
 * scripts/migrate-clickhouse.mjs, scripts/deploy-staging.sh, or anything
 * under infra/, and it never forces merges or materialization — physical
 * deletion happens only during normal ClickHouse merges.
 *
 * The CLI imports the compiled @spectro/pipeline distribution directly
 * (packages/pipeline/dist/index.js), so build it first:
 *   pnpm --filter @spectro/pipeline build
 *
 * Requirements:
 *   SPECTRO_POSTGRES_URL                  read-only retention state source
 *   SPECTRO_CLICKHOUSE_URL                ClickHouse HTTP endpoint
 *   SPECTRO_CLICKHOUSE_ADMIN_USER / _PASSWORD (fallback: USER/PASSWORD)
 *   SPECTRO_QUOTA_CUSTODY_PROVIDER=aws-kms+object-lock-s3 plus the managed
 *   custody environment variables consumed by resolveManagedQuotaCustodyConfigFromEnv
 *   SPECTRO_RETENTION_MAX_CLOCK_SKEW_MS   optional clock-skew bound (default 5000)
 *
 * Credentials are never written to URLs, logs, or error output.
 */

import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const PIPELINE_DIST_URL = new URL('../packages/pipeline/dist/index.js', import.meta.url);
const CLICKHOUSE_IDENTIFIER_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/u;
const OWNER_C4_APPROVAL_PATTERN = /^[A-Za-z0-9._:/-]{4,128}$/u;
const REMOVE_REASON_PATTERN = /^[A-Za-z0-9._:/-]{4,256}$/u;
const DEFAULT_CLICKHOUSE_URL = 'http://localhost:8123';
const DEFAULT_MAX_CLOCK_SKEW_MS = 5_000;
const ACTIONS = new Set(['plan', 'apply', 'remove', 'status']);

const USAGE = `Usage: node scripts/retention-physical-ttl.mjs <--plan|--apply|--remove|--status> [options]

Actions:
  --plan     Verify custody, policy floor, clock skew, mode and coverage,
             then print the exact ALTER TABLE ... MODIFY TTL ... DELETE
             statement without executing it.
  --apply    Run every --plan check, then execute the MODIFY TTL statement
             against ClickHouse. Requires --confirm-owner-c4-approval.
  --remove   Execute ALTER TABLE ... REMOVE TTL to stop future physical
             deletion. Requires --confirm-remove.
  --status   Read-only ClickHouse snapshot: active part count/bytes, mutation
             counts, disk free/total, TTL clause presence, and the count of
             logically expired rows still physically present.

Options:
  --database <name>                 ClickHouse database (default: spectro)
  --table <name>                    ClickHouse table (default: events_v1)
  --confirm-owner-c4-approval <ref> required for --apply (audit reference)
  --confirm-remove <reason-ref>     required for --remove
  --help                            show this help
`;

function usageError(message) {
  return new Error(`${message}\n\n${USAGE}`);
}

function parseArgs(argv) {
  const args = {
    action: undefined,
    database: 'spectro',
    table: 'events_v1',
    confirmOwnerC4Approval: undefined,
    confirmRemove: undefined,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const nextValue = () => {
      index += 1;
      const value = argv[index];
      if (value === undefined) {
        throw usageError(`Missing value for ${arg}.`);
      }
      return value;
    };
    if (arg === '--help' || arg === '-h') {
      args.help = true;
    } else if (arg === '--plan') {
      args.action = 'plan';
    } else if (arg === '--apply') {
      args.action = 'apply';
    } else if (arg === '--remove') {
      args.action = 'remove';
    } else if (arg === '--status') {
      args.action = 'status';
    } else if (arg === '--database') {
      args.database = nextValue();
    } else if (arg === '--table') {
      args.table = nextValue();
    } else if (arg === '--confirm-owner-c4-approval') {
      args.confirmOwnerC4Approval = nextValue();
    } else if (arg === '--confirm-remove') {
      args.confirmRemove = nextValue();
    } else {
      throw usageError(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

/** Refuses conflicting, missing, or invalid inputs before any import or I/O. */
function validateArgs(args) {
  if (args.help) {
    return;
  }
  if (args.action === undefined) {
    throw usageError('Exactly one action is required: --plan, --apply, --remove, or --status.');
  }
  if (!ACTIONS.has(args.action)) {
    throw usageError(`Unknown action: ${args.action}`);
  }
  if (!CLICKHOUSE_IDENTIFIER_PATTERN.test(args.database)) {
    throw usageError('--database must match ^[a-zA-Z_][a-zA-Z0-9_]{0,63}$.');
  }
  if (!CLICKHOUSE_IDENTIFIER_PATTERN.test(args.table)) {
    throw usageError('--table must match ^[a-zA-Z_][a-zA-Z0-9_]{0,63}$.');
  }
  if (args.action === 'apply') {
    if (args.confirmOwnerC4Approval === undefined) {
      throw usageError(
        '--apply performs physical row deletion and requires --confirm-owner-c4-approval <audit-ref> from the Gate C4 sign-off record.',
      );
    }
    if (!OWNER_C4_APPROVAL_PATTERN.test(args.confirmOwnerC4Approval)) {
      throw usageError('--confirm-owner-c4-approval must match ^[A-Za-z0-9._:/-]{4,128}$.');
    }
  } else if (args.confirmOwnerC4Approval !== undefined) {
    throw usageError('--confirm-owner-c4-approval is only valid with --apply.');
  }
  if (args.action === 'remove') {
    if (args.confirmRemove === undefined) {
      throw usageError(
        '--remove stops future physical deletion and requires --confirm-remove <reason-ref>.',
      );
    }
    if (!REMOVE_REASON_PATTERN.test(args.confirmRemove)) {
      throw usageError('--confirm-remove must match ^[A-Za-z0-9._:/-]{4,256}$.');
    }
  } else if (args.confirmRemove !== undefined) {
    throw usageError('--confirm-remove is only valid with --remove.');
  }
}

/** Redacts URL userinfo, raw keys, PEM blocks, and AWS key IDs from output. */
function sanitizeText(text) {
  return String(text)
    .replaceAll(/\/\/[^/\s:@]+:[^/\s@]+@/gu, '//***:***@')
    .replaceAll(/spk_[A-Za-z0-9_-]{8,}/gu, '[redacted]')
    .replaceAll(/\bAKIA[0-9A-Z]{16}\b/gu, '[redacted]')
    .replaceAll(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu,
      '[redacted]',
    );
}

async function loadPipeline() {
  try {
    return await import(PIPELINE_DIST_URL.href);
  } catch {
    throw new Error(
      'Compiled @spectro/pipeline exports are missing. Run: pnpm --filter @spectro/pipeline build',
    );
  }
}

function loadPostgresDriver() {
  // The repository root has no runtime dependencies; resolve the postgres
  // driver from the API package's workspace installation (CJS build).
  try {
    const apiRequire = createRequire(join(REPO_ROOT, 'apps', 'api', 'package.json'));
    return apiRequire('postgres');
  } catch {
    throw new Error('The postgres driver is unavailable; run `pnpm install` first.');
  }
}

function parseMaxClockSkewMs(rawValue) {
  if (rawValue === undefined || rawValue.trim() === '') {
    return DEFAULT_MAX_CLOCK_SKEW_MS;
  }
  const parsed = Number(rawValue.trim());
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 60_000) {
    throw new Error('SPECTRO_RETENTION_MAX_CLOCK_SKEW_MS must be an integer between 0 and 60000.');
  }
  return parsed;
}

function clickHouseCredentials() {
  const url = process.env.SPECTRO_CLICKHOUSE_URL?.trim() || DEFAULT_CLICKHOUSE_URL;
  const username =
    process.env.SPECTRO_CLICKHOUSE_ADMIN_USER?.trim() ||
    process.env.SPECTRO_CLICKHOUSE_USER?.trim() ||
    'spectro';
  const password =
    process.env.SPECTRO_CLICKHOUSE_ADMIN_PASSWORD?.trim() ||
    process.env.SPECTRO_CLICKHOUSE_PASSWORD?.trim() ||
    'spectro_local';
  return { url, username, password };
}

async function clickHousePost(url, username, password, query) {
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`,
      },
      body: query,
    });
  } catch {
    throw new Error('ClickHouse connection failed. Check SPECTRO_CLICKHOUSE_URL and credentials.');
  }
  const text = await response.text();
  if (!response.ok) {
    const detail = sanitizeText(text).slice(0, 400);
    throw new Error(
      `ClickHouse rejected the request (HTTP ${response.status})${detail ? `: ${detail}` : ''}.`,
    );
  }
  return text;
}

async function clickHouseJson(url, username, password, query, params = {}) {
  const target = new URL(url);
  for (const [key, value] of Object.entries(params)) {
    target.searchParams.set(`param_${key}`, String(value));
  }
  const text = await clickHousePost(target.toString(), username, password, `${query} FORMAT JSON`);
  const parsed = JSON.parse(text);
  return parsed.data;
}

/**
 * Loads the retention state with managed-custody startup and policy-floor
 * verification, validates clock skew, and (when `requirePhysical` is set)
 * refuses anything but a verified `physical` mode. Returns the trusted clock
 * only while retention is active.
 */
async function loadRetentionState({ requirePhysical }) {
  const pipeline = await loadPipeline();
  const postgresUrl = process.env.SPECTRO_POSTGRES_URL?.trim();
  if (!postgresUrl) {
    throw new Error('SPECTRO_POSTGRES_URL is required for retention policy checks.');
  }
  const custody = pipeline.createManagedQuotaCustody(
    pipeline.resolveManagedQuotaCustodyConfigFromEnv(process.env),
  );
  await custody.verifyStartup();
  const maxClockSkewMs = parseMaxClockSkewMs(process.env.SPECTRO_RETENTION_MAX_CLOCK_SKEW_MS);
  const postgres = loadPostgresDriver()(postgresUrl, { max: 2, onnotice: () => {} });
  try {
    const port = pipeline.createRetentionPolicyPort(
      async () => {
        const [row] = await postgres`SELECT quota.get_retention_state() AS state`;
        return row.state;
      },
      { policyProtection: custody.policyProtection },
    );
    const state = await port.getRetentionState();
    if (requirePhysical && state.mode !== 'physical') {
      throw new Error(
        `physical TTL is blocked: retention mode is '${state.mode}' and must be 'physical'.`,
      );
    }
    if (state.mode !== 'off' && !state.coverageVerified) {
      throw new Error('retention is blocked: event-index and replay coverage is not verified.');
    }
    const trustedNowMs =
      state.mode === 'off'
        ? undefined
        : pipeline.resolveTrustedProcessorNowMs({
            hostNowMs: state.observedHostNowMs ?? Date.now(),
            trustedDbNowMs: state.serverNowMs,
            recoveryFloorMs: state.recoveryFloorMs,
            maxClockSkewMs,
          });
    return { pipeline, state, trustedNowMs };
  } finally {
    await postgres.end().catch(() => undefined);
  }
}

async function runPlan(args) {
  const { pipeline, state, trustedNowMs } = await loadRetentionState({ requirePhysical: true });
  const policy = {
    retentionIntervalMs: state.retentionIntervalMs,
    legacyCutoverMs: state.legacyCutoverMs,
  };
  const modifySql = pipeline.buildClickHouseModifyTtlSql({
    database: args.database,
    table: args.table,
    policy,
  });
  console.log(`retention mode: ${state.mode}`);
  console.log(`coverage verified: ${state.coverageVerified}`);
  console.log(`policy revision: ${state.policyRevision}`);
  console.log(`retention interval ms: ${state.retentionIntervalMs}`);
  console.log(`legacy cutover ms: ${state.legacyCutoverMs}`);
  console.log(`trusted now ms: ${trustedNowMs}`);
  console.log(`plan SQL (not executed):\n${modifySql}`);
}

async function runApply(args) {
  const { pipeline, state } = await loadRetentionState({ requirePhysical: true });
  const policy = {
    retentionIntervalMs: state.retentionIntervalMs,
    legacyCutoverMs: state.legacyCutoverMs,
  };
  const modifySql = pipeline.buildClickHouseModifyTtlSql({
    database: args.database,
    table: args.table,
    policy,
  });
  const { url, username, password } = clickHouseCredentials();
  await clickHousePost(url, username, password, modifySql);
  console.log(`applied: ${modifySql}`);
  console.log(`owner c4 approval ref: ${args.confirmOwnerC4Approval}`);
  console.log(
    'Physical deletion now happens only during normal ClickHouse merges; no immediate disk reclaim is promised.',
  );
}

async function runRemove(args) {
  const pipeline = await loadPipeline();
  const removeSql = pipeline.buildClickHouseRemoveTtlSql({
    database: args.database,
    table: args.table,
  });
  console.error(
    'WARNING: removing the TTL clause stops FUTURE physical deletion only. ' +
      'Rows already reclaimed by TTL merges cannot be restored by removing the TTL clause.',
  );
  const { url, username, password } = clickHouseCredentials();
  await clickHousePost(url, username, password, removeSql);
  console.log(`removed TTL: ${removeSql}`);
  console.log(`remove reason ref: ${args.confirmRemove}`);
}

async function runStatus(args) {
  const pipeline = await loadPipeline();
  const { url, username, password } = clickHouseCredentials();
  const { database, table } = args;

  const [parts] = await clickHouseJson(
    url,
    username,
    password,
    `SELECT count() AS active_part_count, sum(bytes_on_disk) AS active_part_bytes
     FROM system.parts
     WHERE active AND database = '${database}' AND table = '${table}'`,
  );
  console.log(`active_parts: ${parts.active_part_count}`);
  console.log(`active_part_bytes: ${parts.active_part_bytes}`);

  const [mutations] = await clickHouseJson(
    url,
    username,
    password,
    `SELECT countIf(NOT is_done) AS active_mutations, countIf(latest_fail_reason != '') AS failed_mutations
     FROM system.mutations
     WHERE database = '${database}' AND table = '${table}'`,
  );
  console.log(`active_mutations: ${mutations.active_mutations}`);
  console.log(`failed_mutations: ${mutations.failed_mutations}`);

  const disks = await clickHouseJson(
    url,
    username,
    password,
    'SELECT name, free_space, total_space FROM system.disks ORDER BY name',
  );
  for (const disk of disks) {
    console.log(`disk ${disk.name}: free ${disk.free_space} / total ${disk.total_space}`);
  }

  const [tableInfo] = await clickHouseJson(
    url,
    username,
    password,
    `SELECT create_table_query FROM system.tables WHERE database = '${database}' AND name = '${table}'`,
  );
  const ttlClausePresent = /\bTTL\b/u.test(tableInfo.create_table_query ?? '');
  console.log(`ttl_clause_present: ${ttlClausePresent}`);

  try {
    const { state, trustedNowMs } = await loadRetentionState({ requirePhysical: false });
    if (state.mode === 'off' || trustedNowMs === undefined) {
      console.log(`expired_but_physically_present: n/a (retention mode is '${state.mode}')`);
    } else {
      const expired = await clickHouseJson(
        url,
        username,
        password,
        `SELECT count() AS count FROM ${database}.${table} FINAL
         WHERE ${pipeline.CLICKHOUSE_LOGICAL_EXPIRY_PREDICATE}`,
        {
          retentionTrustedNowMs: trustedNowMs,
          retentionIntervalMs: state.retentionIntervalMs,
          retentionLegacyCutoverMs: state.legacyCutoverMs,
        },
      );
      console.log(`expired_but_physically_present: ${expired[0].count}`);
    }
  } catch (error) {
    console.log(`expired_but_physically_present: unavailable (${sanitizeText(error.message)})`);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  validateArgs(args);
  if (args.help) {
    console.log(USAGE);
    return;
  }
  if (args.action === 'plan') {
    await runPlan(args);
  } else if (args.action === 'apply') {
    await runApply(args);
  } else if (args.action === 'remove') {
    await runRemove(args);
  } else {
    await runStatus(args);
  }
}

main().catch((error) => {
  const message =
    error && typeof error.message === 'string' ? sanitizeText(error.message) : String(error);
  console.error(`retention-physical-ttl: error: ${message}`);
  if (message.includes('Usage:')) {
    process.exitCode = 2;
  } else {
    process.exitCode = 1;
  }
});
