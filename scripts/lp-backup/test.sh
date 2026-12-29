#!/usr/bin/env bash
# npm run test:lp-backup (lead machine PR-10). Local only: builds a throwaway
# Postgres from every migration, backs it up with a throwaway age key, runs
# the restore drill, and checks the refusals. Never touches any Supabase
# project. Needs initdb/pg_ctl/psql/pg_dump/pg_restore and age.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
# shellcheck source=lib.sh
. "$HERE/lib.sh"
command -v age >/dev/null && command -v age-keygen >/dev/null || lp_die "age / age-keygen not installed"

T="$(mktemp -d)"
SRC_DIR="$T/src"
cleanup() { lp_stop_pg "$SRC_DIR"; rm -rf "$T"; }
trap cleanup EXIT

PASS=0; FAIL=0
ok()  { PASS=$((PASS+1)); echo "ok   $1"; }
bad() { FAIL=$((FAIL+1)); echo "FAIL $1"; }
check() { local name="$1"; shift; if "$@" >/dev/null 2>&1; then ok "$name"; else bad "$name"; fi; }
refuses() { local name="$1"; shift; if "$@" >/dev/null 2>&1; then bad "$name"; else ok "$name"; fi; }

# --- compare logic -----------------------------------------------------------
printf 'lp.a\t5\nlp.b\t2\n' > "$T/b.tsv"; printf 'lp.a\t7\nlp.b\t2\n' > "$T/a.tsv"
printf 'lp.a\t6\nlp.b\t2\n' > "$T/r_ok.tsv"; printf 'lp.a\t8\nlp.b\t2\n' > "$T/r_hi.tsv"
printf 'lp.a\t6\n' > "$T/r_missing.tsv"; : > "$T/empty.tsv"
check   "compare: count between before and after passes" lp_compare_counts "$T/b.tsv" "$T/a.tsv" "$T/r_ok.tsv"
refuses "compare: count above the source fails"          lp_compare_counts "$T/b.tsv" "$T/a.tsv" "$T/r_hi.tsv"
refuses "compare: a table missing from the restore fails" lp_compare_counts "$T/b.tsv" "$T/a.tsv" "$T/r_missing.tsv"
refuses "compare: nothing to compare fails"              lp_compare_counts "$T/empty.tsv" "$T/empty.tsv" "$T/empty.tsv"

# --- source database from the migrations --------------------------------------
lp_start_pg "$SRC_DIR" 55462
SRC=(-h "$LP_PG_HOST" -p "$LP_PG_PORT" -U postgres)
lp_prepare_restore_db "$ROOT"
for f in "$ROOT"/supabase/migrations/*.sql; do
  sed -E '/create extension if not exists (pg_cron|pg_net)/d' "$f" > "$T/m.sql"
  lp_local_psql -d lp_test -f "$T/m.sql" >"$T/m.out" 2>&1 || { cat "$T/m.out"; lp_die "migration failed: $(basename "$f")"; }
done
# Fill it the way the database tests do (leads, consent, events, audit chain,
# acceptance runs), so the backup carries triggers, sequences and frozen rows.
V1_SHA="$(cd "$ROOT" && node --experimental-strip-types --no-warnings scripts/test-lp-consent.mjs --print-sha)"
for t in test.sql test_intake.sql test_tpmo.sql test_router.sql test_forms.sql test_measure.sql test_acceptance.sql; do
  lp_local_psql -d lp_test -t -A -o /dev/null -v v1_sha="$V1_SHA" -f "$ROOT/scripts/lp-db-test/$t" >>"$T/fill.out" 2>&1 \
    || { tail -20 "$T/fill.out"; lp_die "fixture fill failed at $t"; }
done
SRC_URL="postgresql://postgres@/lp_test?host=$LP_PG_HOST&port=$LP_PG_PORT"
LEADS="$(lp_local_psql -d lp_test -t -A -c 'select count(*) from lp.leads')"
[ "$LEADS" -gt 0 ] && ok "source has leads to back up ($LEADS)" || bad "source has leads to back up"
AUDIT_BEFORE="$(lp_local_psql -d lp_test -t -A -c "select coalesce(string_agg(row_hash, '' order by id), '') from lp.audit_log" | sha256sum | cut -c1-16)"
ROWS="$(lp_counts "$SRC_URL" | awk -F'\t' '{s+=$2} END{print s+0}')"
[ "$ROWS" -gt 0 ] && ok "source has seeded rows to back up" || bad "source has seeded rows to back up"

age-keygen -o "$T/key.txt" 2>/dev/null
RECIPIENT="$(age-keygen -y "$T/key.txt")"
age-keygen -o "$T/other.txt" 2>/dev/null

# --- refusals ------------------------------------------------------------------
refuses "backup refuses without a recipient" env -u AGE_RECIPIENT SOURCE_DB_URL="$SRC_URL" OUT_DIR="$T/o0" bash "$HERE/backup.sh"
refuses "backup refuses a private key as recipient" env SOURCE_DB_URL="$SRC_URL" AGE_RECIPIENT="$(grep AGE-SECRET "$T/key.txt")" OUT_DIR="$T/o0" bash "$HERE/backup.sh"
refuses "backup refuses without a source" env -u SOURCE_DB_URL AGE_RECIPIENT="$RECIPIENT" OUT_DIR="$T/o0" bash "$HERE/backup.sh"

# --- a real backup ---------------------------------------------------------------
if SOURCE_DB_URL="$SRC_URL" AGE_RECIPIENT="$RECIPIENT" OUT_DIR="$T/out" bash "$HERE/backup.sh" >"$T/backup.out" 2>&1; then
  ok "backup + restore check pass"
else
  bad "backup + restore check pass"; cat "$T/backup.out"
fi
AGE_FILE="$(ls "$T"/out/*.tar.age 2>/dev/null | head -1 || true)"
[ -n "$AGE_FILE" ] && ok "encrypted file written" || bad "encrypted file written"
[ "$(ls "$T/out" | grep -cv -E '\.tar\.age(\.sha256)?$' || true)" = "0" ] && ok "only .tar.age and .sha256 left (no plaintext)" || bad "only .tar.age and .sha256 left (no plaintext)"
head -c 21 "$AGE_FILE" 2>/dev/null | grep -q 'age-encryption.org/v1' && ok "file is age ciphertext" || bad "file is age ciphertext"
! grep -aq 'consent_text_versions' "$AGE_FILE" && ok "no table name readable in the ciphertext" || bad "no table name readable in the ciphertext"
! grep -Eq 'lp\.[a-z_]+|public\.[a-z_]+|postgres(ql)?://' "$T/backup.out" && ok "log names no table and no connection string" || bad "log names no table and no connection string"
grep -q 'restore check passed' "$T/backup.out" && ok "log reports the restore check" || bad "log reports the restore check"

# --- drill -------------------------------------------------------------------------
if bash "$HERE/restore-drill.sh" --file "$AGE_FILE" --identity "$T/key.txt" >"$T/drill.out" 2>&1; then
  ok "restore drill passes with the right key"
else
  bad "restore drill passes with the right key"; cat "$T/drill.out"
fi
grep -q 'RESTORE DRILL PASSED' "$T/drill.out" && ok "drill prints the pass line" || bad "drill prints the pass line"

# Same drill with --keep: the restored audit chain must be byte-identical and
# the restored triggers must still refuse an UPDATE (append-only survives).
if bash "$HERE/restore-drill.sh" --file "$AGE_FILE" --identity "$T/key.txt" --keep >"$T/keep.out" 2>&1; then
  KH="$(sed -n 's/.*psql -h \([^ ]*\) -p \([0-9]*\) .*/\1/p' "$T/keep.out")"
  KP="$(sed -n 's/.*psql -h \([^ ]*\) -p \([0-9]*\) .*/\2/p' "$T/keep.out")"
  KPSQL=(psql -X -q -t -A -h "$KH" -p "$KP" -U postgres -d lp_test)
  AUDIT_AFTER="$("${KPSQL[@]}" -c "select coalesce(string_agg(row_hash, '' order by id), '') from lp.audit_log" | sha256sum | cut -c1-16)"
  [ "$AUDIT_AFTER" = "$AUDIT_BEFORE" ] && ok "restored audit_log hash chain is identical" || bad "restored audit_log hash chain is identical"
  if "${KPSQL[@]}" -c "update lp.consent_records set captured_at = captured_at" >/dev/null 2>&1 \
     && [ "$("${KPSQL[@]}" -c 'select count(*) from lp.consent_records')" != "0" ]; then
    bad "restored consent_records still refuse UPDATE"
  else
    ok "restored consent_records still refuse UPDATE"
  fi
  NEXT_ID="$("${KPSQL[@]}" -c "select nextval(pg_get_serial_sequence('lp.audit_log','id')) > coalesce((select max(id) from lp.audit_log), 0)")"
  [ "$NEXT_ID" = "t" ] && ok "restored sequences continue after the last row" || bad "restored sequences continue after the last row"
  LP_PGBIN="$(lp_pgbin)"; lp_stop_pg "$KH"; rm -rf "$(dirname "$KH")"
else
  bad "restore drill --keep"; cat "$T/keep.out"
fi

( cd "$T/out" && zip -q "$T/artifact.zip" ./*.tar.age ./*.sha256 2>/dev/null ) || true
if [ -f "$T/artifact.zip" ]; then
  check "restore drill accepts the Actions artifact zip" bash "$HERE/restore-drill.sh" --file "$T/artifact.zip" --identity "$T/key.txt"
fi
refuses "restore drill fails with the wrong key" bash "$HERE/restore-drill.sh" --file "$AGE_FILE" --identity "$T/other.txt"
mkdir -p "$T/tamper"; cp "$AGE_FILE" "$AGE_FILE.sha256" "$T/tamper/"
TF="$T/tamper/$(basename "$AGE_FILE")"; printf 'x' | dd of="$TF" bs=1 seek=200 conv=notrunc 2>/dev/null
refuses "restore drill fails on a damaged file" bash "$HERE/restore-drill.sh" --file "$TF" --identity "$T/key.txt"
refuses "restore drill refuses the production project as target" bash "$HERE/restore-drill.sh" --file "$AGE_FILE" --identity "$T/key.txt" \
  --target "postgresql://postgres.$PROD_REF:x@aws-0-us-east-1.pooler.supabase.com:5432/postgres"

# Post-quantum key (age 1.3+), the recommended key for public artifacts.
if age-keygen -pq -o "$T/pq.txt" >/dev/null 2>&1; then
  PQ_RECIPIENT="$(age-keygen -y "$T/pq.txt")"
  if SOURCE_DB_URL="$SRC_URL" AGE_RECIPIENT="$PQ_RECIPIENT" OUT_DIR="$T/pq-out" bash "$HERE/backup.sh" >/dev/null 2>&1 \
     && bash "$HERE/restore-drill.sh" --file "$(ls "$T"/pq-out/*.tar.age | head -1)" --identity "$T/pq.txt" >/dev/null 2>&1; then
    ok "post-quantum key (age1pq1...) backup + drill"
  else
    bad "post-quantum key (age1pq1...) backup + drill"
  fi
else
  echo "skip post-quantum key test (this age has no -pq)"
fi

# --- workflow --------------------------------------------------------------------------
WF="$ROOT/.github/workflows/lp-backup.yml"
check   "workflow: nightly schedule"            grep -Eq "cron: '[0-9]+ [0-9]+ \* \* \*'" "$WF"
check   "workflow: artifact kept 30 days"       grep -Eq 'retention-days: 30$' "$WF"
check   "workflow: off until LP_BACKUP_ENABLED" grep -q "vars.LP_BACKUP_ENABLED == 'true'" "$WF"
refuses "workflow: never runs on pull requests" grep -Eq '^\s*pull_request' "$WF"
check   "workflow: read-only token"             grep -Eq '^\s+contents: read$' "$WF"

echo
echo "$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
