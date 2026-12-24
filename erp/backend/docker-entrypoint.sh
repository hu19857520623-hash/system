#!/bin/sh
set -e
if [ "${AUTO_SCHEMA_SYNC:-false}" = "true" ]; then
  echo "[entrypoint] AUTO_SCHEMA_SYNC=true is disabled on shared ERP/OMS MySQL to prevent dropping OMS tables. Run controlled SQL migrations instead." >&2
fi
exec "$@"
