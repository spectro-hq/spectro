SELECT jsonb_build_object(
  'captured_at', clock_timestamp(),
  'database', current_database(),
  'server_version', current_setting('server_version'),
  'server_version_num', current_setting('server_version_num'),
  'database_size_bytes', pg_database_size(current_database()),
  'wal_dir_bytes', (SELECT coalesce(sum(size), 0) FROM pg_ls_waldir()),
  'settings', (
    SELECT jsonb_object_agg(name, setting)
    FROM pg_settings
    WHERE name IN (
      'max_connections', 'shared_buffers', 'work_mem', 'maintenance_work_mem',
      'wal_level', 'wal_buffers', 'checkpoint_timeout', 'max_wal_size', 'min_wal_size',
      'autovacuum', 'synchronous_commit', 'fsync', 'full_page_writes',
      'track_counts', 'track_io_timing', 'default_statistics_target',
      'max_parallel_maintenance_workers', 'max_parallel_workers',
      'server_version', 'TimeZone', 'DateStyle'
    )
  ),
  'relations', (
    SELECT jsonb_agg(jsonb_build_object(
      'name', c.relname,
      'kind', c.relkind,
      'heap_bytes', pg_relation_size(c.oid),
      'table_bytes', pg_table_size(c.oid),
      'index_bytes', pg_indexes_size(c.oid),
      'total_bytes', pg_total_relation_size(c.oid),
      'live_tuples', coalesce(st.n_live_tup, 0),
      'dead_tuples', coalesce(st.n_dead_tup, 0),
      'mod_since_analyze', coalesce(st.n_mod_since_analyze, 0),
      'seq_scan', coalesce(st.seq_scan, 0),
      'idx_scan', coalesce(st.idx_scan, 0),
      'last_vacuum', st.last_vacuum,
      'last_autovacuum', st.last_autovacuum,
      'last_analyze', st.last_analyze,
      'last_autoanalyze', st.last_autoanalyze
    ) ORDER BY c.relname)
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_stat_user_tables st ON st.relid = c.oid
    WHERE n.nspname = 'quota' AND c.relkind IN ('r', 'p')
  ),
  'indexes', (
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'table', t.relname,
      'index', i.relname,
      'bytes', pg_relation_size(i.oid)
    ) ORDER BY t.relname, i.relname), '[]'::jsonb)
    FROM pg_index x
    JOIN pg_class t ON t.oid = x.indrelid
    JOIN pg_class i ON i.oid = x.indexrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'quota'
  ),
  'row_counts', (
    SELECT coalesce(jsonb_object_agg(table_name, row_count), '{}'::jsonb)
    FROM (
      SELECT c.relname AS table_name,
        (xpath(
          '/row/cnt/text()',
          query_to_xml(
            format('SELECT count(*) AS cnt FROM %I.%I', n.nspname, c.relname),
            false, true, ''
          )
        ))[1]::text::bigint AS row_count
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'quota' AND c.relkind IN ('r', 'p')
      ORDER BY c.relname
    ) counts
  ),
  'pg_stat_database', (
    SELECT to_jsonb(d) FROM pg_stat_database d WHERE d.datname = current_database()
  ),
  'pg_stat_wal', (SELECT to_jsonb(w) FROM pg_stat_wal w),
  'pg_stat_checkpointer', (
    SELECT coalesce(jsonb_agg(to_jsonb(c)), '[]'::jsonb) FROM pg_stat_checkpointer c
  ),
  'pg_stat_bgwriter', (
    SELECT coalesce(jsonb_agg(to_jsonb(b)), '[]'::jsonb) FROM pg_stat_bgwriter b
  )
);
