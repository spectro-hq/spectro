import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import postgres from 'postgres';
import { afterAll, describe, expect, it } from 'vitest';

const enabled = process.env.SPECTRO_INTEGRATION === '1';
const suite = enabled ? describe : describe.skip;

const repoRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const migrationsDir = join(repoRoot, 'apps/api/migrations');
const migrateScriptPath = join(repoRoot, 'apps/api/dist/migrate.js');
const stagingDir = join(repoRoot, 'infra/staging');
const composePath = join(stagingDir, 'compose.yaml');
const postgresInitPath = join(stagingDir, 'postgres-init.sh');
const preflightScriptPath = join(stagingDir, 'postgres-quota-preflight.sh');
const grantIngestPath = join(stagingDir, 'grant-ingest.sh');

const PREFLIGHT_CONTAINER_WRAPPER = [
  'set -eu',
  'IFS= read -r pw',
  'tmp=$(mktemp)',
  'trap "rm -f \\"$tmp\\"" EXIT',
  'cat > "$tmp"',
  'printf "%s\\n" "$pw" | sh "$tmp"',
].join('\n');

const EXPECTED_ROLES = [
  'spectro_api',
  'spectro_ingest',
  'spectro_migrator',
  'spectro_quota_owner',
  'spectro_quota_processor',
  'spectro_quota_reader',
  'spectro_quota_reconciler',
  'spectro_quota_reserver',
] as const;

interface CommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface StartedContainer {
  readonly id: string;
  readonly name: string;
  readonly port: number;
}

interface RoleRow {
  readonly rolname: string;
  readonly rolsuper: boolean;
  readonly rolcreatedb: boolean;
  readonly rolcreaterole: boolean;
  readonly rolreplication: boolean;
  readonly rolbypassrls: boolean;
}

interface MembershipRow {
  readonly member: string;
  readonly inherit_option: boolean;
  readonly set_option: boolean;
}

const startedContainers: string[] = [];

function randomPassword(): string {
  return randomBytes(18).toString('base64url');
}

function runCommand(
  command: string,
  args: readonly string[],
  options: { readonly env?: NodeJS.ProcessEnv; readonly stdin?: string } = {},
): Promise<CommandResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      cwd: repoRoot,
      env: options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    child.on('error', rejectPromise);
    child.on('close', (code) => {
      resolvePromise({
        code: code ?? -1,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin);
    }
    child.stdin.end();
  });
}

async function readPostgresImage(): Promise<string> {
  const compose = await readFile(composePath, 'utf8');
  const match = /^\s*image:\s*(postgres:[^\s]+)\s*$/mu.exec(compose);
  if (!match?.[1]) {
    throw new Error('Could not find postgres image tag in infra/staging/compose.yaml');
  }
  return match[1];
}

async function removeContainer(name: string): Promise<void> {
  await runCommand('docker', ['rm', '-f', name]);
}

async function waitForPostgresTcp(
  user: string,
  password: string,
  port: number,
  containerName: string,
): Promise<void> {
  const deadline = Date.now() + 60_000;
  let lastError: unknown;
  while (Date.now() < deadline) {
    const probe = postgres({
      host: '127.0.0.1',
      port,
      database: 'spectro',
      username: user,
      password,
      max: 1,
      connect_timeout: 2,
    });
    try {
      // oxlint-disable-next-line no-await-in-loop -- poll TCP readiness sequentially.
      await probe`SELECT 1`;
      return;
    } catch (error) {
      lastError = error;
    } finally {
      // oxlint-disable-next-line no-await-in-loop -- close each failed probe before retrying.
      await probe.end({ timeout: 1 });
    }
    // oxlint-disable-next-line no-await-in-loop -- brief backoff between readiness probes.
    await new Promise<void>((resolvePromise) => {
      setTimeout(resolvePromise, 500);
    });
  }
  const logs = await runCommand('docker', ['logs', containerName]);
  throw new Error(
    `Timed out waiting for PostgreSQL container ${containerName}: ${String(lastError)}\n${logs.stderr}`,
  );
}

async function startDisposablePostgres(
  label: string,
  env: Record<string, string>,
  extraArgs: readonly string[] = [],
): Promise<StartedContainer> {
  const image = await readPostgresImage();
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
  const name = `spectro-quota-priv-${label}-${suffix}`;
  startedContainers.push(name);

  const args: string[] = ['run', '-d', '--name', name, '-p', '127.0.0.1:0:5432'];
  for (const [key, value] of Object.entries(env)) {
    args.push('-e', `${key}=${value}`);
  }
  args.push(...extraArgs, image);

  const run = await runCommand('docker', args);
  if (run.code !== 0) {
    throw new Error(`docker run failed for ${name}: ${run.stderr || run.stdout}`);
  }
  const id = run.stdout.trim();

  const portResult = await runCommand('docker', ['port', name, '5432/tcp']);
  if (portResult.code !== 0) {
    throw new Error(`docker port failed for ${name}: ${portResult.stderr || portResult.stdout}`);
  }
  const portMatch = /:(\d+)\s*$/mu.exec(portResult.stdout.trim());
  if (!portMatch?.[1]) {
    throw new Error(`Could not parse mapped port from: ${portResult.stdout}`);
  }
  const port = Number(portMatch[1]);

  await waitForPostgresTcp(
    env.POSTGRES_USER ?? 'spectro_admin',
    env.POSTGRES_PASSWORD ?? '',
    port,
    name,
  );
  return { id, name, port };
}

async function listMigrationNames(): Promise<string[]> {
  const names = (await readdir(migrationsDir)).filter((name) => name.endsWith('.sql'));
  // oxlint-disable-next-line unicorn/no-array-sort -- configured TypeScript lib predates toSorted.
  names.sort();
  return names;
}

async function runGrantIngest(containerName: string, migratorPassword: string): Promise<void> {
  const rawScript = await readFile(grantIngestPath, 'utf8');
  const script = rawScript.replace('--host postgres', '--host 127.0.0.1');
  if (script === rawScript) {
    throw new Error('Expected --host postgres in infra/staging/grant-ingest.sh');
  }
  const result = await runCommand(
    'docker',
    ['exec', '-i', '-e', `PGPASSWORD=${migratorPassword}`, containerName, 'sh', '-eu'],
    { stdin: script },
  );
  if (result.code !== 0) {
    throw new Error(`grant-ingest failed: ${result.stderr || result.stdout}`);
  }
}

async function runPreflight(
  containerName: string,
  adminPassword: string,
  migratorPassword: string,
): Promise<void> {
  const preflightScript = await readFile(preflightScriptPath, 'utf8');
  const result = await runCommand(
    'docker',
    [
      'exec',
      '-i',
      '-e',
      `PGPASSWORD=${adminPassword}`,
      '-e',
      'POSTGRES_USER=spectro_admin',
      '-e',
      'POSTGRES_DB=spectro',
      '-e',
      'PGHOST=127.0.0.1',
      containerName,
      'sh',
      '-c',
      PREFLIGHT_CONTAINER_WRAPPER,
    ],
    { stdin: `${migratorPassword}\n${preflightScript}` },
  );
  if (result.code !== 0) {
    throw new Error(`postgres-quota-preflight.sh failed: ${result.stderr || result.stdout}`);
  }
}

async function runMigrateDist(migratorPassword: string, port: number): Promise<void> {
  const result = await runCommand(process.execPath, [migrateScriptPath], {
    env: {
      ...process.env,
      SPECTRO_POSTGRES_URL: `postgres://spectro_migrator:${migratorPassword}@127.0.0.1:${String(port)}/spectro`,
    },
  });
  if (result.code !== 0) {
    throw new Error(`migrate.js failed: ${result.stderr || result.stdout}`);
  }
}

async function verifyPrivilegeIsolation(
  port: number,
  adminPassword: string,
  apiPassword: string,
  ingestPassword: string,
  expectedMigrations: readonly string[],
): Promise<{
  readonly roles: RoleRow[];
  readonly quotaOwnerMembers: MembershipRow[];
  readonly recordedMigrations: string[];
}> {
  const adminSql = postgres({
    host: '127.0.0.1',
    port,
    database: 'spectro',
    username: 'spectro_admin',
    password: adminPassword,
    max: 1,
  });
  const apiSql = postgres({
    host: '127.0.0.1',
    port,
    database: 'spectro',
    username: 'spectro_api',
    password: apiPassword,
    max: 1,
  });
  const ingestSql = postgres({
    host: '127.0.0.1',
    port,
    database: 'spectro',
    username: 'spectro_ingest',
    password: ingestPassword,
    max: 1,
  });

  try {
    const roles = await adminSql<RoleRow[]>`
      SELECT rolname, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls
      FROM pg_roles
      WHERE rolname IN ${adminSql([...EXPECTED_ROLES])}
      ORDER BY rolname
    `;
    const quotaOwnerMembers = await adminSql<MembershipRow[]>`
      SELECT member.rolname AS member, m.inherit_option, m.set_option
      FROM pg_auth_members m
      JOIN pg_roles granted ON granted.oid = m.roleid
      JOIN pg_roles member ON member.oid = m.member
      WHERE granted.rolname = 'spectro_quota_owner'
      ORDER BY member.rolname
    `;
    const migrationRows = await adminSql<{ readonly name: string }[]>`
      SELECT name FROM control_plane_migrations ORDER BY name
    `;
    const [ownership] = await adminSql<
      {
        readonly public_schema_owner: string;
        readonly ledger_owner: string;
        readonly api_owned_public_objects: number;
      }[]
    >`
      SELECT
        (SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'public') AS public_schema_owner,
        (
          SELECT pg_get_userbyid(c.relowner)
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relname = 'control_plane_migrations'
        ) AS ledger_owner,
        (
          SELECT count(*)::int
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          JOIN pg_roles r ON r.oid = c.relowner
          WHERE n.nspname = 'public'
            AND r.rolname = 'spectro_api'
            AND c.relkind IN ('r', 'p', 'v', 'm', 'S')
        ) AS api_owned_public_objects
    `;
    expect(ownership).toEqual({
      public_schema_owner: 'spectro_migrator',
      ledger_owner: 'spectro_migrator',
      api_owned_public_objects: 0,
    });

    const [membershipChecks] = await adminSql<
      {
        readonly api_in_migrator: boolean;
        readonly migrator_in_api: boolean;
        readonly ingest_in_migrator: boolean;
        readonly migrator_in_ingest: boolean;
        readonly api_in_quota_owner: boolean;
        readonly ingest_in_quota_owner: boolean;
        readonly ingest_in_quota_reader: boolean;
      }[]
    >`
      SELECT
        pg_has_role('spectro_api', 'spectro_migrator', 'MEMBER') AS api_in_migrator,
        pg_has_role('spectro_migrator', 'spectro_api', 'MEMBER') AS migrator_in_api,
        pg_has_role('spectro_ingest', 'spectro_migrator', 'MEMBER') AS ingest_in_migrator,
        pg_has_role('spectro_migrator', 'spectro_ingest', 'MEMBER') AS migrator_in_ingest,
        pg_has_role('spectro_api', 'spectro_quota_owner', 'MEMBER') AS api_in_quota_owner,
        pg_has_role('spectro_ingest', 'spectro_quota_owner', 'MEMBER') AS ingest_in_quota_owner,
        pg_has_role('spectro_ingest', 'spectro_quota_reader', 'MEMBER') AS ingest_in_quota_reader
    `;
    expect(membershipChecks).toEqual({
      api_in_migrator: false,
      migrator_in_api: false,
      ingest_in_migrator: false,
      migrator_in_ingest: false,
      api_in_quota_owner: false,
      ingest_in_quota_owner: false,
      ingest_in_quota_reader: false,
    });

    const quotaReaderMembers = await adminSql<MembershipRow[]>`
      SELECT member.rolname AS member, m.inherit_option, m.set_option
      FROM pg_auth_members m
      JOIN pg_roles granted ON granted.oid = m.roleid
      JOIN pg_roles member ON member.oid = m.member
      WHERE granted.rolname = 'spectro_quota_reader'
      ORDER BY member.rolname
    `;
    expect(quotaReaderMembers).toEqual([
      { member: 'spectro_api', inherit_option: true, set_option: false },
    ]);

    // Verify spectro_api can read bounded usage via inherited spectro_quota_reader
    // execute privilege without assuming spectro_quota_reader or spectro_quota_owner.
    const [apiUsageRow] = await apiSql<{ readonly usage: unknown }[]>`
      SELECT quota.get_project_usage('prj_priv_drill') AS usage
    `;
    expect(apiUsageRow?.usage).toMatchObject({
      project_id: 'prj_priv_drill',
      mode: 'off',
      events: { confirmed: 0, pending: 0, limit: null, remaining: null },
      bytes: { confirmed: 0, pending: 0, limit: null, remaining: null },
      environments: [],
      previous_periods_pending_count: 0,
    });

    // Verify spectro_api can read default-off retention state via inherited
    // spectro_quota_reader without direct access to quota.retention_state.
    const [apiRetentionRow] = await apiSql<{ readonly state: unknown }[]>`
      SELECT quota.get_retention_state() AS state
    `;
    expect(apiRetentionRow?.state).toMatchObject({
      status: 'ok',
      policy_revision: 1,
      switch_mode: 'off',
      state_mode: 'off',
      mode: 'off',
      recovery_floor_ms: 0,
      coverage_verified: false,
    });
    const retentionServerNow = (apiRetentionRow?.state as Record<string, unknown> | undefined)
      ?.server_now_ms;
    expect(typeof retentionServerNow).toBe('number');
    expect(Number.isSafeInteger(retentionServerNow) && (retentionServerNow as number) > 0).toBe(
      true,
    );
    await expect(apiSql.unsafe('SELECT count(*) FROM quota.retention_state')).rejects.toThrow(
      /permission denied/i,
    );

    // Verify spectro_api cannot assume quota owner or reader, invoke non-reader quota functions,
    // read quota tables, create/alter objects in public, or read/modify the migration ledger.
    await expect(
      apiSql.begin(async (tx) => {
        await tx.unsafe('SET LOCAL ROLE spectro_quota_owner');
      }),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      apiSql.begin(async (tx) => {
        await tx.unsafe('SET LOCAL ROLE spectro_quota_reader');
      }),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      apiSql.unsafe("SELECT quota.operator_release(1, 'drill', 'drill', 'drill', '[]'::jsonb)"),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      apiSql.unsafe(
        'SELECT quota.admit(NULL::text, NULL::text, NULL::text, NULL::text, NULL::bigint, NULL::jsonb, NULL::jsonb, NULL::jsonb)',
      ),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      apiSql.unsafe(
        'SELECT quota.admit(NULL::text, NULL::text, NULL::text, NULL::text, NULL::bigint, NULL::jsonb, NULL::jsonb, NULL::jsonb, 1000)',
      ),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      apiSql.unsafe(
        "SELECT quota.admit_checked(NULL::text, NULL::text, NULL::text, NULL::text, NULL::bigint, NULL::jsonb, NULL::jsonb, NULL::jsonb, 1000, 'enforce', 1, 1)",
      ),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      apiSql.unsafe("SELECT quota.finish_attempt(1, 1, '00000000000000000000000000000000', 'ack')"),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      apiSql.unsafe("SELECT quota.reconcile_ack(1, 'drill', 'drill', 'drill', NULL, NULL)"),
    ).rejects.toThrow(/permission denied/i);
    await expect(apiSql.unsafe('SELECT quota.list_unresolved_reservations(10)')).rejects.toThrow(
      /permission denied/i,
    );
    await expect(apiSql.unsafe('SELECT quota.unresolved_reservation_metrics()')).rejects.toThrow(
      /permission denied/i,
    );
    await expect(
      apiSql.unsafe("SELECT quota.resolve_event_admissions('[]'::jsonb)"),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      apiSql.unsafe("SELECT quota.get_policy_metadata('prj_priv_drill')"),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      apiSql.unsafe('SELECT count(*) FROM quota.admission_reservations'),
    ).rejects.toThrow(/permission denied/i);
    await expect(apiSql.unsafe('CREATE SCHEMA unauthorized_runtime_schema')).rejects.toThrow(
      /permission denied/i,
    );
    await expect(
      apiSql.unsafe('CREATE TABLE public.unauthorized_api_table (id int)'),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      apiSql.unsafe('ALTER TABLE public.organizations ADD COLUMN unauthorized_col text'),
    ).rejects.toThrow(/must be owner/i);
    await expect(
      apiSql.unsafe('ALTER TABLE public.control_plane_migrations ADD COLUMN unauthorized_col text'),
    ).rejects.toThrow(/must be owner/i);
    await expect(
      apiSql.unsafe("INSERT INTO public.control_plane_migrations (name) VALUES ('999_tamper.sql')"),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      apiSql.unsafe(
        "UPDATE public.control_plane_migrations SET name = '999_tamper.sql' WHERE false",
      ),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      apiSql.unsafe('DELETE FROM public.control_plane_migrations WHERE false'),
    ).rejects.toThrow(/permission denied/i);

    // Verify spectro_api retains normal public DML inside a rolled-back transaction.
    const rollbackMarker = new Error('expected_rollback');
    await expect(
      apiSql.begin(async (tx) => {
        await tx`SELECT count(*) FROM public.organizations`;
        await tx`
          INSERT INTO public.organizations (id, name)
          VALUES ('org_priv_drill', 'Privilege Drill Org')
        `;
        throw rollbackMarker;
      }),
    ).rejects.toBe(rollbackMarker);

    // Verify spectro_ingest cannot assume quota owner, invoke operator_release, read quota tables,
    // create schemas/tables in public, or touch the migration ledger even if transaction_read_only is disabled.
    await expect(
      ingestSql.begin(async (tx) => {
        await tx.unsafe('SET LOCAL ROLE spectro_quota_owner');
      }),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      ingestSql.unsafe("SELECT quota.operator_release(1, 'drill', 'drill', 'drill', '[]'::jsonb)"),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      ingestSql.unsafe(
        "SELECT quota.admit_checked(NULL::text, NULL::text, NULL::text, NULL::text, NULL::bigint, NULL::jsonb, NULL::jsonb, NULL::jsonb, 1000, 'enforce', 1, 1)",
      ),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      ingestSql.unsafe("SELECT quota.get_project_usage('prj_priv_drill')"),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      ingestSql.unsafe("SELECT quota.get_policy_metadata('prj_priv_drill')"),
    ).rejects.toThrow(/permission denied/i);
    await expect(ingestSql.unsafe('SELECT quota.get_retention_state()')).rejects.toThrow(
      /permission denied/i,
    );
    await expect(ingestSql.unsafe('SELECT count(*) FROM quota.retention_state')).rejects.toThrow(
      /permission denied/i,
    );
    await expect(
      ingestSql.unsafe('SELECT count(*) FROM quota.admission_reservations'),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      ingestSql.begin(async (tx) => {
        await tx.unsafe('SET LOCAL transaction_read_only = off');
        await tx.unsafe('CREATE SCHEMA unauthorized_runtime_schema');
      }),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      ingestSql.begin(async (tx) => {
        await tx.unsafe('SET LOCAL transaction_read_only = off');
        await tx.unsafe('CREATE TABLE public.unauthorized_ingest_table (id int)');
      }),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      ingestSql.begin(async (tx) => {
        await tx.unsafe('SET LOCAL transaction_read_only = off');
        await tx`DELETE FROM public.control_plane_migrations WHERE false`;
      }),
    ).rejects.toThrow(/permission denied/i);

    // Verify spectro_ingest can read project_write_keys but cannot write even if transaction_read_only is disabled.
    const [keyCount] = await ingestSql<{ readonly count: number }[]>`
      SELECT count(*)::int AS count FROM public.project_write_keys
    `;
    expect(keyCount?.count).toBe(0);
    await expect(
      ingestSql.begin(async (tx) => {
        await tx.unsafe('SET LOCAL transaction_read_only = off');
        await tx`DELETE FROM public.project_write_keys WHERE false`;
      }),
    ).rejects.toThrow(/permission denied/i);

    const recordedMigrations = migrationRows.map((row) => row.name);
    expect(recordedMigrations).toEqual(expectedMigrations);
    return { roles, quotaOwnerMembers, recordedMigrations };
  } finally {
    await Promise.all([
      adminSql.end({ timeout: 2 }),
      apiSql.end({ timeout: 2 }),
      ingestSql.end({ timeout: 2 }),
    ]);
  }
}

async function assertNoApiLedgerPrivileges(port: number, adminPassword: string): Promise<void> {
  const adminSql = postgres({
    host: '127.0.0.1',
    port,
    database: 'spectro',
    username: 'spectro_admin',
    password: adminPassword,
    max: 1,
  });
  try {
    const [row] = await adminSql<
      {
        readonly ledger_owner: string;
        readonly can_select: boolean;
        readonly can_insert: boolean;
        readonly can_update: boolean;
        readonly can_delete: boolean;
      }[]
    >`
      SELECT
        pg_get_userbyid(c.relowner) AS ledger_owner,
        has_table_privilege('spectro_api', c.oid, 'SELECT') AS can_select,
        has_table_privilege('spectro_api', c.oid, 'INSERT') AS can_insert,
        has_table_privilege('spectro_api', c.oid, 'UPDATE') AS can_update,
        has_table_privilege('spectro_api', c.oid, 'DELETE') AS can_delete
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = 'control_plane_migrations'
    `;
    expect(row).toEqual({
      ledger_owner: 'spectro_migrator',
      can_select: false,
      can_insert: false,
      can_update: false,
      can_delete: false,
    });
  } finally {
    await adminSql.end({ timeout: 2 });
  }
}

suite('staging PostgreSQL upgrade and runtime privilege isolation (P1-5 & P1-6)', () => {
  afterAll(async () => {
    await Promise.all(startedContainers.map((name) => removeContainer(name)));
  }, 30_000);

  it('upgrades a simulated PR 2 staging volume via preflight and restricted spectro_migrator', async () => {
    const adminPassword = randomPassword();
    const migratorPassword = randomPassword();
    const apiPassword = randomPassword();
    const ingestPassword = randomPassword();

    const container = await startDisposablePostgres('upgrade', {
      POSTGRES_USER: 'spectro_admin',
      POSTGRES_PASSWORD: adminPassword,
      POSTGRES_DB: 'spectro',
    });

    const adminSql = postgres({
      host: '127.0.0.1',
      port: container.port,
      database: 'spectro',
      username: 'spectro_admin',
      password: adminPassword,
      max: 1,
    });

    try {
      const [apiRoleDdl] = await adminSql<{ readonly ddl: string }[]>`
        SELECT format(
          'CREATE ROLE spectro_api LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',
          ${apiPassword}::text
        ) AS ddl
      `;
      const [ingestRoleDdl] = await adminSql<{ readonly ddl: string }[]>`
        SELECT format(
          'CREATE ROLE spectro_ingest LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',
          ${ingestPassword}::text
        ) AS ddl
      `;
      if (!apiRoleDdl || !ingestRoleDdl) {
        throw new Error('Failed to build role DDL');
      }
      await adminSql.unsafe(apiRoleDdl.ddl);
      await adminSql.unsafe(ingestRoleDdl.ddl);
      await adminSql.unsafe(`
        CREATE ROLE spectro_quota_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
        CREATE ROLE spectro_quota_reserver NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
        CREATE ROLE spectro_quota_processor NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
        CREATE ROLE spectro_quota_reader NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
        GRANT spectro_quota_owner TO spectro_api WITH INHERIT FALSE, SET TRUE;
        REVOKE ALL ON DATABASE spectro FROM PUBLIC;
        GRANT CONNECT, CREATE ON DATABASE spectro TO spectro_api;
        GRANT CONNECT ON DATABASE spectro TO spectro_ingest;
        REVOKE ALL ON SCHEMA public FROM PUBLIC;
        ALTER SCHEMA public OWNER TO spectro_api;
        GRANT USAGE ON SCHEMA public TO spectro_ingest;
        ALTER ROLE spectro_ingest SET default_transaction_read_only = on;
      `);

      const allMigrations = await listMigrationNames();
      const prePr3Migrations = allMigrations.filter(
        (name) => name < '013_quota_fenced_publish.sql',
      );
      const apiSql = postgres({
        host: '127.0.0.1',
        port: container.port,
        database: 'spectro',
        username: 'spectro_api',
        password: apiPassword,
        max: 1,
      });
      try {
        await apiSql`
          CREATE TABLE IF NOT EXISTS control_plane_migrations (
            name text PRIMARY KEY,
            applied_at timestamptz NOT NULL DEFAULT now()
          )
        `;
        for (const name of prePr3Migrations) {
          // oxlint-disable-next-line no-await-in-loop -- migrations must apply in lexical order.
          const source = await readFile(join(migrationsDir, name), 'utf8');
          // oxlint-disable-next-line no-await-in-loop -- sequential transactional migration execution.
          await apiSql.begin(async (tx) => {
            await tx.unsafe(source);
            await tx`INSERT INTO control_plane_migrations (name) VALUES (${name})`;
          });
        }

        // Before preflight, restricted spectro_api gets an actionable error on migration 013.
        const migration013 = await readFile(
          join(migrationsDir, '013_quota_fenced_publish.sql'),
          'utf8',
        );
        await expect(
          apiSql.begin(async (tx) => {
            await tx.unsafe(migration013);
          }),
        ).rejects.toThrow(
          /Missing role spectro_quota_reconciler: run infra\/staging\/postgres-quota-preflight\.sh/,
        );
      } finally {
        await apiSql.end({ timeout: 2 });
      }

      // Run real preflight twice to confirm idempotency, then run real migrate.js and grant-ingest.sh as spectro_migrator.
      await runPreflight(container.name, adminPassword, migratorPassword);
      await runPreflight(container.name, adminPassword, migratorPassword);
      await runMigrateDist(migratorPassword, container.port);
      await runGrantIngest(container.name, migratorPassword);

      const verified = await verifyPrivilegeIsolation(
        container.port,
        adminPassword,
        apiPassword,
        ingestPassword,
        allMigrations,
      );
      expect(verified.roles.map((role) => role.rolname)).toEqual([...EXPECTED_ROLES]);
      for (const role of verified.roles) {
        expect(role).toMatchObject({
          rolsuper: false,
          rolcreatedb: false,
          rolcreaterole: false,
          rolreplication: false,
          rolbypassrls: false,
        });
      }
      expect(verified.quotaOwnerMembers).toEqual([
        { member: 'spectro_migrator', inherit_option: false, set_option: true },
      ]);
      expect(verified.recordedMigrations).toContain('013_quota_fenced_publish.sql');
      expect(verified.recordedMigrations).toContain('014_quota_usage_read.sql');
      expect(verified.recordedMigrations).toContain('015_quota_policy_metadata.sql');
      expect(verified.recordedMigrations).toContain('016_retention_logical_expiry.sql');
      expect(verified.recordedMigrations).toContain('017_self_serve_onboarding.sql');
    } finally {
      await adminSql.end({ timeout: 2 });
      await removeContainer(container.name);
    }
  }, 90_000);

  it('bootstraps a fresh staging volume via postgres-init.sh with isolated runtime privileges', async () => {
    const adminPassword = randomPassword();
    const migratorPassword = randomPassword();
    const apiPassword = randomPassword();
    const ingestPassword = randomPassword();

    const container = await startDisposablePostgres(
      'fresh',
      {
        POSTGRES_USER: 'spectro_admin',
        POSTGRES_PASSWORD: adminPassword,
        POSTGRES_DB: 'spectro',
        POSTGRES_MIGRATOR_PASSWORD: migratorPassword,
        POSTGRES_API_PASSWORD: apiPassword,
        POSTGRES_INGEST_PASSWORD: ingestPassword,
      },
      ['-v', `${postgresInitPath}:/docker-entrypoint-initdb.d/001_roles.sh:ro`],
    );

    try {
      const allMigrations = await listMigrationNames();
      // Ledger must be owned by spectro_migrator with zero spectro_api privileges
      // before migrate runs and immediately after migrate (before grant-ingest).
      await assertNoApiLedgerPrivileges(container.port, adminPassword);
      await runMigrateDist(migratorPassword, container.port);
      await assertNoApiLedgerPrivileges(container.port, adminPassword);
      await runGrantIngest(container.name, migratorPassword);

      const verified = await verifyPrivilegeIsolation(
        container.port,
        adminPassword,
        apiPassword,
        ingestPassword,
        allMigrations,
      );
      expect(verified.roles.map((role) => role.rolname)).toEqual([...EXPECTED_ROLES]);
      for (const role of verified.roles) {
        expect(role).toMatchObject({
          rolsuper: false,
          rolcreatedb: false,
          rolcreaterole: false,
          rolreplication: false,
          rolbypassrls: false,
        });
      }
      expect(verified.quotaOwnerMembers).toEqual([
        { member: 'spectro_migrator', inherit_option: false, set_option: true },
      ]);
      expect(verified.recordedMigrations).toEqual(allMigrations);
    } finally {
      await removeContainer(container.name);
    }
  }, 90_000);
});
