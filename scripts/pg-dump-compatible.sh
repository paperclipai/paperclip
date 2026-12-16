#!/bin/sh
set -eu

database_url=""
for argument do
  case "$argument" in
    --dbname=*) database_url=${argument#--dbname=} ;;
  esac
done

client_root=${PAPERCLIP_POSTGRES_CLIENT_ROOT:-/usr/lib/postgresql}
if [ -z "$database_url" ]; then
  exec "$client_root/18/bin/pg_dump" "$@"
fi

psql_bin=${PAPERCLIP_PSQL_SELECTOR_PATH:-$client_root/18/bin/psql}
server_version_num=$("$psql_bin" \
  --dbname="$database_url" \
  --no-psqlrc \
  --tuples-only \
  --no-align \
  --command="SHOW server_version_num")

case "$server_version_num" in
  ""|*[!0-9]*)
    echo "Could not determine the PostgreSQL server version" >&2
    exit 1
    ;;
esac

server_major=$((server_version_num / 10000))
pg_dump_bin="$client_root/$server_major/bin/pg_dump"
if [ ! -x "$pg_dump_bin" ]; then
  echo "No pg_dump client is installed for PostgreSQL $server_major" >&2
  exit 1
fi

exec "$pg_dump_bin" "$@"
