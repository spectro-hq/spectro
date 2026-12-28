#!/bin/sh
set -eu
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v migrator_password="$POSTGRES_MIGRATOR_PASSWORD" \
  -v api_password="$POSTGRES_API_PASSWORD" \
  -v ingest_password="$POSTGRES_INGEST_PASSWORD" <<'SQL'
BEGIN;
CREATE ROLE spectro_migrator LOGIN PASSWORD :'migrator_password'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE spectro_api LOGIN PASSWORD :'api_password'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE spectro_ingest LOGIN PASSWORD :'ingest_password'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE spectro_quota_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE spectro_quota_reserver NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE spectro_quota_processor NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE spectro_quota_reader NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE spectro_quota_reconciler NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
-- Only the dedicated migration account holds database CREATE, public schema
-- ownership, migration ledger ownership, and SET ROLE membership in
-- spectro_quota_owner. Runtime roles (spectro_api and spectro_ingest) never
-- hold quota-owner membership, schema ownership, or database CREATE.
GRANT CONNECT, CREATE ON DATABASE spectro TO spectro_migrator;
GRANT spectro_quota_owner TO spectro_migrator WITH INHERIT FALSE, SET TRUE;
GRANT spectro_quota_reader TO spectro_api WITH INHERIT TRUE, SET FALSE;
REVOKE ALL ON DATABASE spectro FROM PUBLIC;
GRANT CONNECT ON DATABASE spectro TO spectro_api, spectro_ingest;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
ALTER SCHEMA public OWNER TO spectro_migrator;
GRANT USAGE ON SCHEMA public TO spectro_api, spectro_ingest;
-- Pre-create the migration ledger before registering default DML privileges so
-- runtime roles never hold privileges on control_plane_migrations even transiently.
CREATE TABLE public.control_plane_migrations (
  name text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.control_plane_migrations OWNER TO spectro_migrator;
REVOKE ALL ON TABLE public.control_plane_migrations FROM PUBLIC, spectro_api, spectro_ingest;
ALTER DEFAULT PRIVILEGES FOR ROLE spectro_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO spectro_api;
ALTER DEFAULT PRIVILEGES FOR ROLE spectro_migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO spectro_api;
ALTER ROLE spectro_ingest SET default_transaction_read_only = on;
COMMIT;
SQL
