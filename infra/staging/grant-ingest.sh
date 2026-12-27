#!/bin/sh
set -eu
psql -v ON_ERROR_STOP=1 --host postgres --username spectro_migrator --dbname spectro <<'SQL'
BEGIN;
DO $grant_api$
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
$grant_api$;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO spectro_api;
COMMIT;
SQL
