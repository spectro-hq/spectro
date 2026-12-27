#!/bin/sh
set -eu
psql -v ON_ERROR_STOP=1 --host postgres --username spectro_migrator --dbname spectro <<'SQL'
GRANT SELECT ON public.project_write_keys TO spectro_ingest;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO spectro_api;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO spectro_api;
REVOKE ALL ON TABLE public.control_plane_migrations FROM PUBLIC, spectro_api, spectro_ingest;
SQL
