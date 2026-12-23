#!/usr/bin/env bash
set -euo pipefail

PASSWORD="${PGKRAMA_TEST_PASSWORD:-pgkrama-test}"
DEFAULT_VERSIONS="15 16 17 18"
port_for() { echo $((55400 + $1)); }
name_for() { echo "pgkrama-test-pg$1"; }

usage() {
  cat <<'EOF'
Throwaway PostgreSQL containers for the integration tests.

  scripts/test-db.sh up [versions...]   start (default: 15 16 17 18), wait until ready
  scripts/test-db.sh down               stop and remove them
  scripts/test-db.sh status
  scripts/test-db.sh env [version]      print the PGKRAMA_TEST_PG line for `eval`
  scripts/test-db.sh tls-up             PostgreSQL 18 with TLS on port 55443 (certificate for "localhost" only)
  scripts/test-db.sh tls-down
  scripts/test-db.sh tls-env            print PGKRAMA_TEST_PG_TLS and PGKRAMA_TEST_PG_CA for `eval`

Containers listen on 127.0.0.1 only: PostgreSQL <v> on port 55400+<v> (for example 55418).
EOF
}

cmd="${1:-help}"
shift || true

case "$cmd" in
  up)
    versions="${*:-$DEFAULT_VERSIONS}"
    for v in $versions; do
      name="$(name_for "$v")"
      if docker ps --format '{{.Names}}' | grep -qx "$name"; then
        echo "PostgreSQL $v already running on port $(port_for "$v")"
        continue
      fi
      docker run -d --rm --name "$name" \
        -p "127.0.0.1:$(port_for "$v"):5432" \
        -e POSTGRES_PASSWORD="$PASSWORD" \
        "postgres:$v-alpine" \
        -c fsync=off -c synchronous_commit=off -c full_page_writes=off -c max_connections=200 >/dev/null
    done
    for v in $versions; do
      name="$(name_for "$v")"
      for _ in $(seq 1 60); do
        if docker exec "$name" pg_isready -q -h 127.0.0.1 -U postgres 2>/dev/null; then break; fi
        sleep 1
      done
      docker exec "$name" pg_isready -h 127.0.0.1 -U postgres >/dev/null \
        || { echo "PostgreSQL $v did not become ready" >&2; exit 1; }
      echo "PostgreSQL $v ready on 127.0.0.1:$(port_for "$v")"
    done
    ;;
  down)
    for v in $DEFAULT_VERSIONS; do
      docker rm -f "$(name_for "$v")" >/dev/null 2>&1 && echo "stopped PostgreSQL $v" || true
    done
    ;;
  status)
    docker ps --filter "name=pgkrama-test-pg" --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}'
    ;;
  env)
    v="${1:-18}"
    echo "export PGKRAMA_TEST_PG='host=127.0.0.1 port=$(port_for "$v") user=postgres password=$PASSWORD dbname=postgres'"
    ;;
  tls-up)
    certs="${TMPDIR:-/tmp}/pgkrama-test-tls"
    rm -rf "$certs"
    mkdir -p "$certs"
    (
      cd "$certs"
      openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.crt -days 30 -subj "/CN=pgkrama test CA" >/dev/null 2>&1
      openssl req -newkey rsa:2048 -nodes -keyout server.key -out server.csr -subj "/CN=localhost" >/dev/null 2>&1
      printf 'subjectAltName=DNS:localhost\nbasicConstraints=CA:FALSE\n' > san.cnf
      openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -out server.crt -days 30 -extfile san.cnf >/dev/null 2>&1
      chmod 644 ca.crt server.crt server.key
    )
    docker rm -f pgkrama-test-pg-tls >/dev/null 2>&1 || true
    docker run -d --rm --name pgkrama-test-pg-tls \
      -p 127.0.0.1:55443:5432 \
      -e POSTGRES_PASSWORD="$PASSWORD" \
      -v "$certs:/certs:ro" \
      --entrypoint sh "postgres:18-alpine" -c \
      'cp /certs/server.crt /certs/server.key /tmp/ && chown postgres:postgres /tmp/server.* && chmod 600 /tmp/server.key && exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/tmp/server.crt -c ssl_key_file=/tmp/server.key -c fsync=off' >/dev/null
    for _ in $(seq 1 60); do
      docker exec pgkrama-test-pg-tls pg_isready -q -h 127.0.0.1 -U postgres 2>/dev/null && break
      sleep 1
    done
    docker exec pgkrama-test-pg-tls pg_isready -h 127.0.0.1 -U postgres >/dev/null \
      || { echo "TLS PostgreSQL did not become ready" >&2; exit 1; }
    echo "PostgreSQL 18 with TLS ready on 127.0.0.1:55443 (CA: $certs/ca.crt)"
    ;;
  tls-down)
    docker rm -f pgkrama-test-pg-tls >/dev/null 2>&1 && echo "stopped TLS PostgreSQL" || true
    ;;
  tls-env)
    certs="${TMPDIR:-/tmp}/pgkrama-test-tls"
    echo "export PGKRAMA_TEST_PG_TLS='host=localhost port=55443 user=postgres password=$PASSWORD dbname=postgres'"
    echo "export PGKRAMA_TEST_PG_CA='$certs/ca.crt'"
    ;;
  *)
    usage
    ;;
esac
