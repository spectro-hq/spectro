import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  loadClickHouseMigrations,
  runClickHouseMigrations,
  splitSqlStatements,
} from '../../scripts/migrate-clickhouse.mjs';

function verifyLanding(rootFile) {
  // Exercise the real acceptance path with local documents and no network access.
  const harness = `
    ssh() {
      case "$*" in
        *CONSOLE_HOST*) echo console.test ;;
        *INGEST_HOST*) echo ingest.test ;;
        *) return 1 ;;
      esac
    }
    curl() {
      for url in "$@"; do :; done
      case "$url" in
        https://console.test/health|https://ingest.test/health) echo 200 ;;
        https://console.test/v1/auth/session) echo 401 ;;
        https://console.test/) cat "$ROOT_FILE" ;;
        https://console.test/app/) cat apps/web/app/index.html ;;
        *) return 1 ;;
      esac
    }
    source scripts/deploy-staging.sh --verify-only
  `;
  return spawnSync('bash', ['-c', harness], {
    cwd: new URL('../../', import.meta.url),
    env: { ...process.env, ROOT_FILE: rootFile },
    encoding: 'utf8',
  });
}

test('staging accepts the public landing document at the root', () => {
  const result = verifyLanding('apps/web/index.html');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Acceptance passed/);
});

test('staging rejects the console served at both the root and /app/', () => {
  const result = verifyLanding('apps/web/app/index.html');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /root did not serve the landing document/);
});

test('deploy-staging.sh streams ordered ClickHouse migrations before rolling app services', () => {
  const syntax = spawnSync('bash', ['-n', 'scripts/deploy-staging.sh'], {
    cwd: new URL('../../', import.meta.url),
    encoding: 'utf8',
  });
  assert.equal(syntax.status, 0, syntax.stderr);

  const script = readFileSync(new URL('../../scripts/deploy-staging.sh', import.meta.url), 'utf8');
  const preflightIndex = script.indexOf('postgres-quota-preflight.sh');
  const pgMigrateIndex = script.indexOf('$compose run --rm --no-deps migrate');
  const chMigrateIndex = script.indexOf('docker exec -i spectro-staging-clickhouse-1');
  const rollIndex = script.indexOf('$compose up -d --no-deps --no-build --wait');

  assert.ok(preflightIndex > 0, 'postgres quota preflight step missing');
  assert.ok(
    pgMigrateIndex > preflightIndex,
    'postgres quota preflight must run before postgres migrate',
  );
  assert.ok(pgMigrateIndex > 0, 'postgres migrate step missing');
  assert.ok(
    chMigrateIndex > pgMigrateIndex,
    'ClickHouse migration must run after postgres migrate',
  );
  assert.ok(
    rollIndex > chMigrateIndex,
    'ClickHouse migration must run before rolling app services',
  );
  assert.match(
    script,
    /--user "\$CLICKHOUSE_USER" --password "\$CLICKHOUSE_PASSWORD" --multiquery/,
  );
  assert.doesNotMatch(script, /compose\s+exec\s+.*clickhouse/);
  assert.doesNotMatch(script, /CLICKHOUSE_PASSWORD=/);
});

test('migrate-clickhouse runner executes SQL files in lexical order using auth headers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'spectro-ch-migrate-'));
  const requests = [];
  try {
    writeFileSync(
      join(dir, '002_second.sql'),
      '-- comment\nALTER TABLE t ADD COLUMN IF NOT EXISTS b String;\n',
    );
    writeFileSync(join(dir, '001_first.sql'), 'ALTER TABLE t ADD COLUMN IF NOT EXISTS a String;\n');

    const applied = await runClickHouseMigrations({
      url: 'http://clickhouse.test:8123',
      username: 'admin_user',
      password: 'secret_password',
      database: 'spectro',
      migrationsDir: dir,
      fetchImpl: async (url, init) => {
        requests.push({ url: String(url), headers: init.headers, body: init.body });
        return { ok: true, status: 200, text: async () => '' };
      },
    });

    assert.deepEqual(applied, ['001_first.sql', '002_second.sql']);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].body, 'ALTER TABLE t ADD COLUMN IF NOT EXISTS a String');
    assert.equal(requests[1].body, 'ALTER TABLE t ADD COLUMN IF NOT EXISTS b String');
    assert.equal(requests[0].headers['x-clickhouse-user'], 'admin_user');
    assert.equal(requests[0].headers['x-clickhouse-key'], 'secret_password');
    assert.doesNotMatch(requests[0].url, /secret_password/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('splitSqlStatements parses real 002 migration into exactly 3 clean ALTER statements', async () => {
  const migrations = await loadClickHouseMigrations(
    new URL('../../infra/docker/clickhouse/migrations', import.meta.url).pathname,
  );
  const m002 = migrations.find((m) => m.name === '002_events_v1_environment_dimensions.sql');
  assert.ok(m002, '002_events_v1_environment_dimensions.sql must exist');
  assert.equal(m002.statements.length, 3);
  for (const statement of m002.statements) {
    assert.match(statement, /^ALTER TABLE spectro\.events_v1\b/);
    assert.doesNotMatch(statement, /do not drop/i);
    assert.doesNotMatch(statement, /--/);
  }
});

test('splitSqlStatements handles comments, quotes, identifiers, and rejects unterminated syntax', () => {
  const sql = `
    -- comment with ; semicolon and 'unclosed quote
    /* block ; comment -- nested text */
    SELECT 'value; -- not a comment', 'it''s \\'escaped\\'', "col;name", \`tick;id\`;
    /* multi
       line ; comment */
    ALTER TABLE t/*inline*/ADD COLUMN c String;
    -- trailing comment with ; no newline`;
  const statements = splitSqlStatements(sql);
  assert.deepEqual(statements, [
    `SELECT 'value; -- not a comment', 'it''s \\'escaped\\'', "col;name", \`tick;id\``,
    'ALTER TABLE t ADD COLUMN c String',
  ]);

  assert.throws(() => splitSqlStatements('/* unterminated block comment'), /Unterminated block/);
  assert.throws(() => splitSqlStatements("SELECT 'unterminated"), /Unterminated '-quoted/);
  assert.throws(() => splitSqlStatements('SELECT "unterminated'), /Unterminated "-quoted/);
  assert.throws(() => splitSqlStatements('SELECT `unterminated'), /Unterminated `-quoted/);
});
