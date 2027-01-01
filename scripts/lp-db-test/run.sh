#!/usr/bin/env bash
# Runs every migration in supabase/migrations against a throwaway local
# Postgres (16+), then the lead-pipeline assertions in test.sql.
# Never touches any Supabase project. Needs initdb/pg_ctl/psql on the machine.
#
#   bash scripts/lp-db-test/run.sh
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
PGBIN="${PGBIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
[ -x "$PGBIN/initdb" ] || PGBIN="$(dirname "$(command -v initdb)")"

WORK="$(mktemp -d)"
PORT="${PGPORT_TEST:-55432}"
cleanup() { "$PGBIN/pg_ctl" -D "$WORK/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$WORK"; }
trap cleanup EXIT

RUN_AS=()
if [ "$(id -u)" = "0" ]; then
  # initdb refuses to run as root; use the postgres OS user if present.
  chown -R postgres "$WORK" 2>/dev/null && RUN_AS=(su postgres -s /bin/bash -c) || true
fi
run() { if [ ${#RUN_AS[@]} -gt 0 ]; then "${RUN_AS[@]}" "$*"; else bash -c "$*"; fi; }

run "'$PGBIN/initdb' -D '$WORK/data' -U postgres -A trust >/dev/null"
run "'$PGBIN/pg_ctl' -D '$WORK/data' -o '-p $PORT -k $WORK -c listen_addresses=' -l '$WORK/log' -w start >/dev/null"

PSQL=(psql -X -q -v ON_ERROR_STOP=1 -h "$WORK" -p "$PORT" -U postgres)
"${PSQL[@]}" -d postgres -c "create database lp_test" >/dev/null
"${PSQL[@]}" -d lp_test -f "$HERE/stubs.sql" >/dev/null

for f in "$ROOT"/supabase/migrations/*.sql; do
  # pg_cron / pg_net are Supabase-hosted extensions, not needed for these tests.
  sed -E '/create extension if not exists (pg_cron|pg_net)/d' "$f" > "$WORK/m.sql"
  if ! "${PSQL[@]}" -d lp_test -f "$WORK/m.sql" >"$WORK/m.out" 2>&1; then
    echo "MIGRATION FAILED: $(basename "$f")"; cat "$WORK/m.out"; exit 1
  fi
  echo "applied $(basename "$f")"
done

V1_SHA="$(cd "$ROOT" && node --experimental-strip-types --no-warnings scripts/test-lp-consent.mjs --print-sha)"
set +e
STATUS=0
for t in test.sql test_intake.sql test_tpmo.sql test_router.sql test_forms.sql test_measure.sql test_acceptance.sql test_creative.sql test_google_ads.sql test_meta_capi.sql; do
  "${PSQL[@]}" -d lp_test -t -A -o /dev/null -v v1_sha="$V1_SHA" -f "$HERE/$t" >>"$WORK/t.out" 2>&1 || { STATUS=$?; break; }
done
set -e
sed -E 's/^psql:[^ ]+ (NOTICE|WARNING|ERROR): +/\1: /' "$WORK/t.out" | grep -v '^WARNING: .*mirror' || true
exit "$STATUS"
