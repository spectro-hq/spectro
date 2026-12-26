SELECT jsonb_build_object(
  'captured_at', clock_timestamp(),
  'database', current_database(),
  'lsn', pg_current_wal_lsn()::text,
  'lsn_offset_bytes', pg_wal_lsn_diff(pg_current_wal_lsn(), '0/0')::text,
  'pg_stat_wal', (SELECT to_jsonb(w) FROM pg_stat_wal w),
  'pg_stat_database', (
    SELECT to_jsonb(d) FROM pg_stat_database d WHERE d.datname = current_database()
  ),
  'pg_stat_checkpointer', (
    SELECT coalesce(jsonb_agg(to_jsonb(c)), '[]'::jsonb) FROM pg_stat_checkpointer c
  ),
  'pg_stat_bgwriter', (
    SELECT coalesce(jsonb_agg(to_jsonb(b)), '[]'::jsonb) FROM pg_stat_bgwriter b
  )
);
