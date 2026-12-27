#!/bin/sh
set -eu
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v api_password="$POSTGRES_API_PASSWORD" -v ingest_password="$POSTGRES_INGEST_PASSWORD" <<'SQL'
CREATE ROLE spectro_api LOGIN PASSWORD :'api_password';
CREATE ROLE spectro_ingest LOGIN PASSWORD :'ingest_password';
CREATE ROLE spectro_quota_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE spectro_quota_reserver NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE spectro_quota_processor NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE spectro_quota_reader NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE spectro_quota_reconciler NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
-- Migration 012 creates schema quota AUTHORIZATION spectro_quota_owner and
-- then uses SET ROLE to create quota objects owned by the dedicated quota
-- owner; runtime roles remain distinct and are not members of it.
GRANT CREATE ON DATABASE spectro TO spectro_api;
GRANT spectro_quota_owner TO spectro_api WITH INHERIT FALSE, SET TRUE;
REVOKE ALL ON DATABASE spectro FROM PUBLIC;
GRANT CONNECT ON DATABASE spectro TO spectro_api, spectro_ingest;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
ALTER SCHEMA public OWNER TO spectro_api;
GRANT USAGE ON SCHEMA public TO spectro_ingest;
ALTER ROLE spectro_ingest SET default_transaction_read_only = on;
SQL
