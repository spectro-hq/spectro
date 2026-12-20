import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_MIGRATIONS_DIR = resolve(process.cwd(), 'infra/docker/clickhouse/migrations');

export function splitSqlStatements(sql) {
  return sql
    .split(';')
    .map((part) =>
      part
        .split('\n')
        .filter((line) => !line.trimStart().startsWith('--'))
        .join('\n')
        .trim(),
    )
    .filter((statement) => statement.length > 0);
}

export async function loadClickHouseMigrations(migrationsDir = DEFAULT_MIGRATIONS_DIR) {
  const entries = await readdir(migrationsDir, { withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
    .map((entry) => entry.name)
    .toSorted((left, right) => left.localeCompare(right));

  const migrations = [];
  for (const name of files) {
    // oxlint-disable-next-line no-await-in-loop -- migrations must be loaded in lexical order.
    const sql = await readFile(join(migrationsDir, name), 'utf8');
    migrations.push({ name, statements: splitSqlStatements(sql) });
  }
  return migrations;
}

export async function runClickHouseMigrations(options = {}) {
  const url = options.url ?? process.env.SPECTRO_CLICKHOUSE_URL ?? 'http://localhost:8123';
  const username =
    options.username ??
    process.env.SPECTRO_CLICKHOUSE_ADMIN_USER ??
    process.env.SPECTRO_CLICKHOUSE_USER ??
    'spectro';
  const password =
    options.password ??
    process.env.SPECTRO_CLICKHOUSE_ADMIN_PASSWORD ??
    process.env.SPECTRO_CLICKHOUSE_PASSWORD ??
    'spectro_local';
  const database = options.database ?? process.env.SPECTRO_CLICKHOUSE_DATABASE ?? 'spectro';
  const migrationsDir = options.migrationsDir ?? DEFAULT_MIGRATIONS_DIR;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  const endpoint = new URL(url);
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('SPECTRO_CLICKHOUSE_URL must not contain credentials, query params, or hash');
  }

  const migrations = await loadClickHouseMigrations(migrationsDir);
  const applied = [];

  for (const migration of migrations) {
    for (const statement of migration.statements) {
      const target = new URL('/', endpoint);
      target.searchParams.set('database', database);
      // oxlint-disable-next-line no-await-in-loop -- ClickHouse ALTER TABLE mutations must run sequentially in order.
      const response = await fetchImpl(target, {
        method: 'POST',
        headers: {
          'content-type': 'text/plain; charset=utf-8',
          'x-clickhouse-user': username,
          'x-clickhouse-key': password,
        },
        body: statement,
      });
      if (!response.ok) {
        // oxlint-disable-next-line no-await-in-loop -- error body is read once right before throwing.
        const reason = await response.text().catch(() => '');
        throw new Error(
          `ClickHouse migration ${migration.name} failed with HTTP ${response.status}${reason ? `: ${reason.slice(0, 240)}` : ''}`,
        );
      }
    }
    applied.push(migration.name);
  }

  return applied;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const applied = await runClickHouseMigrations();
    for (const name of applied) {
      process.stdout.write(`Applied ClickHouse migration: ${name}\n`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'ClickHouse migration failed';
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }
}
