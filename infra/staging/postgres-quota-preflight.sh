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
BEGIN;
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
GRANT spectro_quota_owner TO spectro_migrator WITH INHERIT FALSE, SET TRUE;
GRANT spectro_quota_reader TO spectro_api WITH INHERIT TRUE, SET FALSE;
ALTER SCHEMA public OWNER TO spectro_migrator;
REVOKE ALL ON SCHEMA public FROM PUBLIC, spectro_api, spectro_ingest;
GRANT USAGE ON SCHEMA public TO spectro_api, spectro_ingest;

-- Ensure the migration ledger exists, is owned by spectro_migrator, and has no
-- runtime privileges before registering default DML privileges.
CREATE TABLE IF NOT EXISTS public.control_plane_migrations (
  name text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.control_plane_migrations OWNER TO spectro_migrator;
REVOKE ALL ON TABLE public.control_plane_migrations FROM PUBLIC, spectro_api, spectro_ingest;

ALTER DEFAULT PRIVILEGES FOR ROLE spectro_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO spectro_api;
ALTER DEFAULT PRIVILEGES FOR ROLE spectro_migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO spectro_api;

-- Remove persistent quota-owner membership, database CREATE, and migrator
-- inheritance of spectro_api from existing PR 2 staging volumes, and transfer
-- existing public objects (including control_plane_migrations) to spectro_migrator.
REVOKE CREATE ON DATABASE spectro FROM spectro_api, spectro_ingest;
DO $harden_ownership$
DECLARE
  obj record;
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
  IF EXISTS (
    SELECT 1
    FROM pg_auth_members m
    JOIN pg_roles granted ON granted.oid = m.roleid
    JOIN pg_roles member ON member.oid = m.member
    WHERE granted.rolname = 'spectro_quota_reader'
      AND member.rolname = 'spectro_ingest'
  ) THEN
    REVOKE spectro_quota_reader FROM spectro_ingest;
  END IF;
  IF EXISTS (
    SELECT 1
    FROM pg_auth_members m
    JOIN pg_roles granted ON granted.oid = m.roleid
    JOIN pg_roles member ON member.oid = m.member
    WHERE granted.rolname = 'spectro_api'
      AND member.rolname = 'spectro_migrator'
  ) THEN
    REVOKE spectro_api FROM spectro_migrator;
  END IF;

  FOR obj IN
    SELECT c.relname, c.relkind
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_roles r ON r.oid = c.relowner
    WHERE n.nspname = 'public'
      AND r.rolname = 'spectro_api'
      AND c.relkind IN ('r', 'p', 'v', 'm')
    ORDER BY c.relname
  LOOP
    IF obj.relkind IN ('r', 'p') THEN
      EXECUTE format('ALTER TABLE public.%I OWNER TO spectro_migrator', obj.relname);
    ELSIF obj.relkind = 'v' THEN
      EXECUTE format('ALTER VIEW public.%I OWNER TO spectro_migrator', obj.relname);
    ELSIF obj.relkind = 'm' THEN
      EXECUTE format('ALTER MATERIALIZED VIEW public.%I OWNER TO spectro_migrator', obj.relname);
    END IF;
  END LOOP;

  FOR obj IN
    SELECT c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_roles r ON r.oid = c.relowner
    WHERE n.nspname = 'public'
      AND r.rolname = 'spectro_api'
      AND c.relkind = 'S'
    ORDER BY c.relname
  LOOP
    EXECUTE format('ALTER SEQUENCE public.%I OWNER TO spectro_migrator', obj.relname);
  END LOOP;

  FOR obj IN
    SELECT p.proname, p.prokind, pg_get_function_identity_arguments(p.oid) AS args
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    JOIN pg_roles r ON r.oid = p.proowner
    WHERE n.nspname = 'public'
      AND r.rolname = 'spectro_api'
      AND p.prokind IN ('f', 'p')
    ORDER BY p.proname
  LOOP
    IF obj.prokind = 'p' THEN
      EXECUTE format('ALTER PROCEDURE public.%I(%s) OWNER TO spectro_migrator', obj.proname, obj.args);
    ELSE
      EXECUTE format('ALTER FUNCTION public.%I(%s) OWNER TO spectro_migrator', obj.proname, obj.args);
    END IF;
  END LOOP;
END
$harden_ownership$;

DO $ledger_and_ingest_grants$
DECLARE
  obj record;
BEGIN
  FOR obj IN
    SELECT c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p', 'v', 'm')
      AND c.relname <> 'control_plane_migrations'
    ORDER BY c.relname
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO spectro_api', obj.relname);
  END LOOP;
  IF to_regclass('public.project_write_keys') IS NOT NULL THEN
    GRANT SELECT ON public.project_write_keys TO spectro_ingest;
  END IF;
  IF to_regclass('public.control_plane_migrations') IS NOT NULL THEN
    REVOKE ALL ON TABLE public.control_plane_migrations FROM PUBLIC, spectro_api, spectro_ingest;
  END IF;
END
$ledger_and_ingest_grants$;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO spectro_api;
COMMIT;
SQL
} | psql -v ON_ERROR_STOP=1 --username "${POSTGRES_USER:-spectro_admin}" --dbname "${POSTGRES_DB:-spectro}"
