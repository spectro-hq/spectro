export const DEFAULT_MIGRATIONS_DIR: string;

export interface ClickHouseMigrationFile {
  readonly name: string;
  readonly statements: readonly string[];
}

export interface RunClickHouseMigrationsOptions {
  readonly url?: string;
  readonly username?: string;
  readonly password?: string;
  readonly database?: string;
  readonly migrationsDir?: string;
  readonly fetchImpl?: typeof globalThis.fetch;
}

export function splitSqlStatements(sql: string): string[];
export function loadClickHouseMigrations(
  migrationsDir?: string,
): Promise<ClickHouseMigrationFile[]>;
export function runClickHouseMigrations(
  options?: RunClickHouseMigrationsOptions,
): Promise<string[]>;
