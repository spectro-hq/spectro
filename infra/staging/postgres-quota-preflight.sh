#!/bin/sh
# Idempotent existing-volume preflight run as the PostgreSQL admin role before
# applying migration 013 with the separated spectro_migrator account.
# Reads POSTGRES_MIGRATOR_PASSWORD from stdin (never argv or env dumps).
set -eu
IFS= read -r migrator_password
case "$migrator_password" in
  ''|*[!A-Za-z0-9_=-]*)
    echo 'Invalid POSTGRES_MIGRATOR_PASSWORD format.' >&2
    exit 1
    ;;
esac
if [ "${#migrator_password}" -lt 16 ] || [ "${#migrator_password}" -gt 128 ]; then
  echo 'Invalid POSTGRES_MIGRATOR_PASSWORD length.' >&2
  exit 1
fi

{
  printf "\\set migrator_password '%s'\n" "$migrator_password"
  cat <<'SQL'
SELECT format(
  'CREATE ROLE spectro_migrator LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',
  :'migrator_password'
)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'spectro_migrator')
\gexec

SELECT format(
  'ALTER ROLE spectro_migrator LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',
  :'migrator_password'
)
\gexec

DO $preflight$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY[
    'spectro_quota_owner',
    'spectro_quota_reserver',
    'spectro_quota_processor',
    'spectro_quota_reader',
    'spectro_quota_reconciler'
  ] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format(
        'CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',
        r
      );
    END IF;
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname IN (
      'spectro_migrator',
      'spectro_quota_owner',
      'spectro_quota_reserver',
      'spectro_quota_processor',
      'spectro_quota_reader',
      'spectro_quota_reconciler'
    )
      AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'Unexpected elevated privileges on a migration or quota role';
  END IF;
END
$preflight$;

GRANT CONNECT, CREATE ON DATABASE spectro TO spectro_migrator;
GRANT ALL ON SCHEMA public TO spectro_migrator;
GRANT spectro_api TO spectro_migrator WITH INHERIT TRUE, SET TRUE;
GRANT spectro_quota_owner TO spectro_migrator WITH INHERIT FALSE, SET TRUE;
ALTER DEFAULT PRIVILEGES FOR ROLE spectro_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO spectro_api;
ALTER DEFAULT PRIVILEGES FOR ROLE spectro_migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO spectro_api;

-- Remove persistent quota-owner membership and database CREATE from runtime
-- roles on existing PR 2 staging volumes.
REVOKE CREATE ON DATABASE spectro FROM spectro_api, spectro_ingest;
DO $revoke_runtime$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_auth_members m
    JOIN pg_roles granted ON granted.oid = m.roleid
    JOIN pg_roles member ON member.oid = m.member
    WHERE granted.rolname = 'spectro_quota_owner'
      AND member.rolname = 'spectro_api'
  ) THEN
    REVOKE spectro_quota_owner FROM spectro_api;
  END IF;
  IF EXISTS (
    SELECT 1
    FROM pg_auth_members m
    JOIN pg_roles granted ON granted.oid = m.roleid
    JOIN pg_roles member ON member.oid = m.member
    WHERE granted.rolname = 'spectro_quota_owner'
      AND member.rolname = 'spectro_ingest'
  ) THEN
    REVOKE spectro_quota_owner FROM spectro_ingest;
  END IF;
END
$revoke_runtime$;
SQL
} | psql -v ON_ERROR_STOP=1 --username "${POSTGRES_USER:-spectro_admin}" --dbname "${POSTGRES_DB:-spectro}"
