#!/bin/sh
set -e
# Render wipes the disk on every restart: without a complete backup setup the app would look fine and then lose everything.
if [ -n "$RENDER" ]; then
  for name in LITESTREAM_BUCKET LITESTREAM_ENDPOINT LITESTREAM_REGION LITESTREAM_ACCESS_KEY_ID LITESTREAM_SECRET_ACCESS_KEY ADMIN_PASSWORD; do
    eval "value=\${$name:-}"
    if [ -z "$value" ]; then echo "Refusing to start: $name is not set" >&2; exit 1; fi
  done
  if [ "${#ADMIN_PASSWORD}" -lt 12 ]; then echo "Refusing to start: ADMIN_PASSWORD needs at least 12 characters" >&2; exit 1; fi
fi
# Free hosts wipe the disk on restart: pull the latest DB copy from object storage first.
if [ -n "$LITESTREAM_BUCKET" ]; then
  litestream restore -config /app/litestream.yml -if-db-not-exists -if-replica-exists "$DB_PATH"
  exec litestream replicate -config /app/litestream.yml -exec "node index.js"
fi
exec node index.js
