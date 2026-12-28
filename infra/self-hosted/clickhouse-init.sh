#!/bin/sh
set -eu
# Generated passwords are exactly one leading 's' followed by 64 lowercase hex
# characters, safe as SQL string literals.
for value in "$CLICKHOUSE_API_PASSWORD" "$CLICKHOUSE_PROCESSOR_PASSWORD"; do
  [ "${#value}" -eq 65 ] || exit 1
  case "$value" in
    s*) ;;
    *) exit 1 ;;
  esac
  case "${value#s}" in
    *[!0-9a-f]* | '') exit 1 ;;
  esac
done
clickhouse-client --user "$CLICKHOUSE_USER" --password "$CLICKHOUSE_PASSWORD" --multiquery <<SQL
CREATE USER spectro_api IDENTIFIED WITH sha256_password BY '$CLICKHOUSE_API_PASSWORD';
GRANT SELECT ON spectro.events_v1 TO spectro_api;
CREATE USER spectro_processor IDENTIFIED WITH sha256_password BY '$CLICKHOUSE_PROCESSOR_PASSWORD';
GRANT INSERT, SELECT ON spectro.events_v1 TO spectro_processor;
SQL
