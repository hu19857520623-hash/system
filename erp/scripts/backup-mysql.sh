#!/bin/sh
set -eu

BACKUP_DIR="${BACKUP_DIR:-/backups}"
KEEP_DAYS="${BACKUP_KEEP_DAYS:-14}"
MYSQL_HOST="${MYSQL_HOST:-mysql}"
MYSQL_DATABASE="${MYSQL_DATABASE:-takealot_erp}"

if [ -z "${MYSQL_PWD:-}" ] && [ -n "${MYSQL_ROOT_PASSWORD:-}" ]; then
  MYSQL_PWD="$MYSQL_ROOT_PASSWORD"
  export MYSQL_PWD
fi

if [ -z "${MYSQL_PWD:-}" ]; then
  echo "MYSQL_ROOT_PASSWORD is required" >&2
  exit 1
fi

mkdir -p "$BACKUP_DIR"

dump_once() {
  ts="$(date +%Y%m%d-%H%M%S)"
  dest="$BACKUP_DIR/takealot_erp-${ts}.sql.gz"
  sql_tmp="$dest.sql.tmp"
  tmp="$dest.tmp"
  rm -f "$sql_tmp" "$tmp"

  i=0
  while [ "$i" -lt 30 ]; do
    if mysqladmin ping -h "$MYSQL_HOST" -uroot --silent >/dev/null 2>&1; then
      break
    fi
    i=$((i + 1))
    sleep 2
  done

  if ! mysqldump \
    -h "$MYSQL_HOST" \
    -uroot \
    --single-transaction \
    --routines \
    --triggers \
    --set-gtid-purged=OFF \
    "$MYSQL_DATABASE" > "$sql_tmp"; then
    rm -f "$sql_tmp" "$tmp"
    echo "backup failed: mysqldump exited non-zero" >&2
    return 1
  fi

  sql_bytes="$(wc -c < "$sql_tmp" | tr -d '[:space:]')"
  if [ "${sql_bytes:-0}" -lt 1024 ]; then
    rm -f "$sql_tmp" "$tmp"
    echo "backup failed: dump unexpectedly small (${sql_bytes:-0} bytes)" >&2
    return 1
  fi

  if ! gzip -c "$sql_tmp" > "$tmp"; then
    rm -f "$sql_tmp" "$tmp"
    echo "backup failed: gzip exited non-zero" >&2
    return 1
  fi
  rm -f "$sql_tmp"

  gz_bytes="$(wc -c < "$tmp" | tr -d '[:space:]')"
  if [ "${gz_bytes:-0}" -lt 256 ]; then
    rm -f "$tmp"
    echo "backup failed: compressed archive unexpectedly small (${gz_bytes:-0} bytes)" >&2
    return 1
  fi

  mv "$tmp" "$dest"
  echo "$dest" > "$BACKUP_DIR/.last-ok"
  echo "backup ok: $dest (${gz_bytes} bytes, raw ${sql_bytes} bytes)"

  find "$BACKUP_DIR" -type f -name 'takealot_erp-*.sql.gz' -mtime +"$KEEP_DAYS" -delete
}

if [ "${1:-}" = "--once" ]; then
  dump_once
  exit $?
fi

dump_once

while :; do
  sleep 86400
  dump_once
done
