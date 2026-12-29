#!/usr/bin/env node
/**
 * Default-off physical TTL operator CLI (ADR-067 PR 8, Gate C4).
 *
 * Status: Draft — Gate C4 open; requires explicit owner and privacy/legal
 * sign-off before live traffic or physical deletion. This script is a
 * standalone opt-in operator tool: it is never imported or invoked by
 * scripts/migrate-clickhouse.mjs, scripts/deploy-staging.sh, or anything
 * under infra/, and it never forces merges or materialization — physical
 * deletion happens only during normal ClickHouse merges, with the implicit
 * materialization mutation explicitly disabled (materialize_ttl_after_modify
 * is sent as both a trailing SETTINGS clause on the reviewed SQL and an HTTP
 * query parameter). The physical TTL deadline is additionally buffered by
 * SPECTRO_RETENTION_MAX_CLOCK_SKEW_MS so a permitted fast ClickHouse clock
 * can never physically delete before the trusted PostgreSQL logical
 * deadline.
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
 * Credentials are never written to URLs, logs, or error output. ClickHouse
 * errors are reduced to their HTTP status and error code/category; response
 * bodies are never forwarded.
 */

import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const PIPELINE_DIST_URL = new URL('../packages/pipeline/dist/index.js', import.meta.url);
const CLICKHOUSE_IDENTIFIER_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/u;
// Confirmation references must start with a non-hyphen alphanumeric so they
// can never be (or contain) a CLI flag, and stay strictly bounded.
const OWNER_C4_APPROVAL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{3,127}$/u;
const REMOVE_REASON_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{3,255}$/u;
// Confirmation references must never carry secret-shaped material (SDK keys,
// PEM blocks, AWS access key IDs) even though they are validated text.
const FORBIDDEN_CONFIRMATION_PATTERN =
  /spk_[A-Za-z0-9_-]{8,}|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|(?:AKIA|ASIA)[0-9A-Z]{16}/iu;
const DEFAULT_CLICKHOUSE_URL = 'http://localhost:8123';
const DEFAULT_MAX_CLOCK_SKEW_MS = 5_000;

const USAGE = `Usage: node scripts/retention-physical-ttl.mjs <--plan|--apply|--remove|--status|--help>

Actions:
  --plan     Verify custody, policy floor, clock skew, mode and coverage,
             then print the exact ALTER TABLE ... MODIFY TTL ... DELETE
             statement (with materialize_ttl_after_modify = 0) without
             executing it.
  --apply    Run every --plan check, then execute the MODIFY TTL statement
             against ClickHouse. Requires --confirm-owner-c4-approval.
  --remove   Execute ALTER TABLE ... REMOVE TTL to stop future physical
             deletion. Requires --confirm-remove.
  --status   Read-only ClickHouse snapshot: active part count/bytes, mutation
             counts, disk free/total, TTL clause presence, and raw plus
             FINAL counts of logically expired rows still physically present.
             Exits non-zero when any snapshot section fails.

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
    actions: [],
    help: false,
    database: 'spectro',
    table: 'events_v1',
    confirmOwnerC4Approval: undefined,
    confirmRemove: undefined,
    seen: new Set(),
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const nextValue = () => {
      index += 1;
      const value = argv[index];
      if (value === undefined) {
        throw usageError(`Missing value for ${arg}.`);
      }
      if (value.startsWith('-')) {
        throw usageError(`Option ${arg} requires a non-option value; got ${value}.`);
      }
      return value;
    };
    const recordOption = (name) => {
      if (args.seen.has(name)) {
        throw usageError(`Duplicate option: ${name}.`);
      }
      args.seen.add(name);
    };
    if (arg === '--help' || arg === '-h') {
      recordOption('--help');
      args.help = true;
    } else if (arg === '--plan' || arg === '--apply' || arg === '--remove' || arg === '--status') {
      recordOption(arg);
      args.actions.push(arg.slice(2));
    } else if (arg === '--database') {
      recordOption(arg);
      args.database = nextValue();
    } else if (arg === '--table') {
      recordOption(arg);
      args.table = nextValue();
    } else if (arg === '--confirm-owner-c4-approval') {
      recordOption(arg);
      args.confirmOwnerC4Approval = nextValue();
    } else if (arg === '--confirm-remove') {
      recordOption(arg);
      args.confirmRemove = nextValue();
    } else {
      throw usageError(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

/** Refuses conflicting, duplicate, missing, or invalid inputs before any import or I/O. */
function validateArgs(args) {
  if (args.help) {
    if (args.actions.length > 0) {
      throw usageError('--help cannot be combined with an action.');
    }
    if (args.seen.size > 1) {
      throw usageError('--help cannot be combined with other options.');
    }
    return;
  }
  if (args.actions.length === 0) {
    throw usageError('Exactly one action is required: --plan, --apply, --remove, or --status.');
  }
  if (args.actions.length > 1) {
    throw usageError(
      `Conflicting actions: ${args.actions.map((action) => `--${action}`).join(' ')}.`,
    );
  }
  const [action] = args.actions;
  if (!CLICKHOUSE_IDENTIFIER_PATTERN.test(args.database)) {
    throw usageError('--database must match ^[a-zA-Z_][a-zA-Z0-9_]{0,63}$.');
  }
  if (!CLICKHOUSE_IDENTIFIER_PATTERN.test(args.table)) {
    throw usageError('--table must match ^[a-zA-Z_][a-zA-Z0-9_]{0,63}$.');
  }
  if (action === 'apply') {
    if (args.confirmOwnerC4Approval === undefined) {
      throw usageError(
        '--apply performs physical row deletion and requires --confirm-owner-c4-approval <audit-ref> from the Gate C4 sign-off record.',
      );
    }
    if (!OWNER_C4_APPROVAL_PATTERN.test(args.confirmOwnerC4Approval)) {
      throw usageError(
        '--confirm-owner-c4-approval must match ^[A-Za-z0-9][A-Za-z0-9._:/-]{3,127}$.',
      );
    }
    if (FORBIDDEN_CONFIRMATION_PATTERN.test(args.confirmOwnerC4Approval)) {
      throw usageError('--confirm-owner-c4-approval must not carry secret-shaped material.');
    }
  } else if (args.confirmOwnerC4Approval !== undefined) {
    throw usageError('--confirm-owner-c4-approval is only valid with --apply.');
  }
  if (action === 'remove') {
    if (args.confirmRemove === undefined) {
      throw usageError(
        '--remove stops future physical deletion and requires --confirm-remove <reason-ref>.',
      );
    }
    if (!REMOVE_REASON_PATTERN.test(args.confirmRemove)) {
      throw usageError('--confirm-remove must match ^[A-Za-z0-9][A-Za-z0-9._:/-]{3,255}$.');
    }
    if (FORBIDDEN_CONFIRMATION_PATTERN.test(args.confirmRemove)) {
      throw usageError('--confirm-remove must not carry secret-shaped material.');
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

/**
 * Reduces a ClickHouse error body to its status and error code/category.
 * Response bodies are never forwarded to logs.
 */
function clickHouseErrorDetail(text) {
  const code = /Code:\s*(\d+)/u.exec(text)?.[1];
  const exception = /(?:DB::)?Exception:\s*([A-Za-z_:]+)/u.exec(text)?.[1];
  const parts = [code === undefined ? undefined : `code ${code}`, exception].filter(Boolean);
  return parts.length === 0 ? '' : ` (${parts.join(', ')})`;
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

async function clickHousePost(url, username, password, query, settings = {}) {
  const target = new URL(url);
  for (const [key, value] of Object.entries(settings)) {
    target.searchParams.set(key, String(value));
  }
  let response;
  try {
    response = await fetch(target.toString(), {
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
    throw new Error(
      `ClickHouse rejected the request (HTTP ${response.status}${clickHouseErrorDetail(text)}).`,
    );
  }
  return text;
}

async function clickHouseJson(url, username, password, query, params = {}, settings = {}) {
  const target = new URL(url);
  for (const [key, value] of Object.entries(params)) {
    target.searchParams.set(`param_${key}`, String(value));
  }
  const text = await clickHousePost(
    target.toString(),
    username,
    password,
    `${query} FORMAT JSON`,
    settings,
  );
  const parsed = JSON.parse(text);
  return parsed.data;
}

/**
 * Reads the ClickHouse server clock in epoch milliseconds and validates it
 * against the trusted PostgreSQL clock. A ClickHouse clock ahead of the
 * trusted clock beyond the configured skew is rejected because physical TTL
 * deletion uses the ClickHouse clock.
 */
async function readValidatedClickHouseNowMs(url, username, password, state, maxClockSkewMs) {
  const pipeline = await loadPipeline();
  const rows = await clickHouseJson(
    url,
    username,
    password,
    'SELECT toUInt64(toUnixTimestamp64Milli(now64(3))) AS now_ms',
  );
  const nowMs = Number(rows[0]?.now_ms);
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
    throw new Error('ClickHouse clock query returned an invalid value.');
  }
  if (state.mode === 'off' || state.serverNowMs === undefined) {
    return { pipeline, nowMs, trustedNowMs: undefined };
  }
  const trustedNowMs = pipeline.resolveTrustedProcessorNowMs({
    hostNowMs: nowMs,
    trustedDbNowMs: state.serverNowMs,
    recoveryFloorMs: state.recoveryFloorMs,
    maxClockSkewMs,
  });
  return { pipeline, nowMs, trustedNowMs };
}

/**
 * Loads the retention state with managed-custody startup and policy-floor
 * verification, validates host clock skew, and (when `requirePhysical` is
 * set) refuses anything but a verified `physical` mode. Returns the trusted
 * clock only while retention is active.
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
    return { pipeline, state, trustedNowMs, maxClockSkewMs };
  } finally {
    await postgres.end().catch(() => undefined);
  }
}

async function runPlan(args) {
  const { pipeline, state, trustedNowMs, maxClockSkewMs } = await loadRetentionState({
    requirePhysical: true,
  });
  const policy = {
    retentionIntervalMs: state.retentionIntervalMs,
    legacyCutoverMs: state.legacyCutoverMs,
  };
  // The physical TTL deadline is buffered by the full permitted clock-skew
  // bound so a fast ClickHouse clock can never delete before the trusted
  // PostgreSQL logical deadline.
  const modifySql = pipeline.buildClickHouseModifyTtlSql({
    database: args.database,
    table: args.table,
    policy,
    clockSkewBufferMs: maxClockSkewMs,
  });
  console.log(`retention mode: ${state.mode}`);
  console.log(`coverage verified: ${state.coverageVerified}`);
  console.log(`policy revision: ${state.policyRevision}`);
  console.log(`retention interval ms: ${state.retentionIntervalMs}`);
  console.log(`legacy cutover ms: ${state.legacyCutoverMs}`);
  console.log(`trusted now ms: ${trustedNowMs}`);
  console.log(`clock skew buffer ms: ${maxClockSkewMs}`);
  console.log('materialize_ttl_after_modify: 0 (implicit TTL materialization disabled)');
  if ((process.env.SPECTRO_CLICKHOUSE_URL?.trim() ?? '') !== '') {
    const { url, username, password } = clickHouseCredentials();
    const { nowMs } = await readValidatedClickHouseNowMs(
      url,
      username,
      password,
      state,
      maxClockSkewMs,
    );
    console.log(`clickhouse clock: ${nowMs} (skew within ${maxClockSkewMs} ms)`);
  } else {
    console.log('clickhouse clock check skipped (SPECTRO_CLICKHOUSE_URL not configured)');
  }
  console.log(`plan SQL (not executed):\n${modifySql}`);
}

async function runApply(args) {
  const { pipeline, state, maxClockSkewMs } = await loadRetentionState({ requirePhysical: true });
  const policy = {
    retentionIntervalMs: state.retentionIntervalMs,
    legacyCutoverMs: state.legacyCutoverMs,
  };
  // The physical TTL deadline is buffered by the full permitted clock-skew
  // bound so a fast ClickHouse clock can never delete before the trusted
  // PostgreSQL logical deadline.
  const modifySql = pipeline.buildClickHouseModifyTtlSql({
    database: args.database,
    table: args.table,
    policy,
    clockSkewBufferMs: maxClockSkewMs,
  });
  const { url, username, password } = clickHouseCredentials();
  const { nowMs } = await readValidatedClickHouseNowMs(
    url,
    username,
    password,
    state,
    maxClockSkewMs,
  );
  console.log(`clickhouse clock: ${nowMs} (skew within ${maxClockSkewMs} ms)`);
  console.log(`clock skew buffer ms: ${maxClockSkewMs}`);
  // The reviewed SQL carries SETTINGS materialize_ttl_after_modify = 0; the
  // HTTP request repeats it as a query parameter so no implicit
  // TTL-materialization mutation is scheduled either way.
  await clickHousePost(url, username, password, modifySql, {
    materialize_ttl_after_modify: 0,
  });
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
  const failures = [];

  const section = async (label, run) => {
    try {
      await run();
    } catch (error) {
      failures.push(`${label}: ${sanitizeText(error.message)}`);
      console.log(`${label}: unavailable (${sanitizeText(error.message)})`);
    }
  };

  await section('active_parts', async () => {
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
  });

  await section('mutations', async () => {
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
  });

  await section('disks', async () => {
    const disks = await clickHouseJson(
      url,
      username,
      password,
      'SELECT name, free_space, total_space FROM system.disks ORDER BY name',
    );
    for (const disk of disks) {
      console.log(`disk ${disk.name}: free ${disk.free_space} / total ${disk.total_space}`);
    }
  });

  await section('ttl_clause', async () => {
    const [tableInfo] = await clickHouseJson(
      url,
      username,
      password,
      `SELECT create_table_query FROM system.tables WHERE database = '${database}' AND name = '${table}'`,
    );
    const ttlClausePresent = /\bTTL\b/u.test(tableInfo.create_table_query ?? '');
    console.log(`ttl_clause_present: ${ttlClausePresent}`);
  });

  // Expired-but-physically-present counts use the NEGATED logical-expiry
  // predicate (the predicate itself selects unexpired rows). The raw count
  // (no FINAL) is the physical reclamation backlog; the FINAL count is the
  // logical view after deduplication.
  await section('expired_but_physically_present', async () => {
    const { state, trustedNowMs } = await loadRetentionState({ requirePhysical: false });
    if (state.mode === 'off' || trustedNowMs === undefined) {
      console.log(`expired_but_physically_present: n/a (retention mode is '${state.mode}')`);
      return;
    }
    const predicate = `NOT (${pipeline.CLICKHOUSE_LOGICAL_EXPIRY_PREDICATE})`;
    const params = {
      retentionTrustedNowMs: trustedNowMs,
      retentionIntervalMs: state.retentionIntervalMs,
      retentionLegacyCutoverMs: state.legacyCutoverMs,
    };
    const [rawCount] = await clickHouseJson(
      url,
      username,
      password,
      `SELECT count() AS count FROM ${database}.${table} WHERE ${predicate}`,
      params,
    );
    const [finalCount] = await clickHouseJson(
      url,
      username,
      password,
      `SELECT count() AS count FROM ${database}.${table} FINAL WHERE ${predicate}`,
      params,
    );
    console.log(`expired_but_physically_present_raw: ${rawCount.count}`);
    console.log(`expired_but_physically_present_final: ${finalCount.count}`);
  });

  if (failures.length > 0) {
    console.error(`retention-physical-ttl: status incomplete (${failures.join('; ')})`);
    throw new Error('Status snapshot is incomplete.');
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  validateArgs(args);
  if (args.help) {
    console.log(USAGE);
    return;
  }
  const [action] = args.actions;
  if (action === 'plan') {
    await runPlan(args);
  } else if (action === 'apply') {
    await runApply(args);
  } else if (action === 'remove') {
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
