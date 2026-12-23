#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

scripts/test-db.sh up
scripts/test-db.sh tls-up
eval "$(scripts/test-db.sh tls-env)"
export PGKRAMA_REQUIRE_DB=1

for version in 15 16 17 18; do
  echo
  echo "=== PostgreSQL $version ==="
  eval "$(scripts/test-db.sh env "$version")"
  cargo test -p pgkrama-core -- --test-threads=4
done

if [ "${1:-}" = "--down" ]; then
  scripts/test-db.sh down
  scripts/test-db.sh tls-down
fi
