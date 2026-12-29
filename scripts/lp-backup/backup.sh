#!/usr/bin/env bash
# Nightly encrypted backup of the lead pipeline (lead machine PR-10).
#
#   SOURCE_DB_URL=postgresql://...  AGE_RECIPIENT=age1...  OUT_DIR=out \
#     bash scripts/lp-backup/backup.sh
#
# 1. Counts rows per table (lp + public), pg_dump (custom format), counts again.
# 2. Restore check: restores the dump into a throwaway local Postgres and
#    compares every table's row count. A dump that does not restore fails here.
# 3. tar(dump + manifest) is encrypted to AGE_RECIPIENT. Only the .age file
#    and its .sha256 are left in OUT_DIR; the plaintext is deleted.
#
# Reads the source; never writes to it. Prints no row, no per-table count and
# no connection string (public Actions logs). Schemas: lp and public only;
# auth, vault (the phone pepper and tick secrets), storage and cron are not
# in the backup.
set -euo pipefail
umask 077

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
# shellcheck source=lib.sh
. "$HERE/lib.sh"

[ -n "${SOURCE_DB_URL:-}" ] || lp_die "SOURCE_DB_URL is not set"
[ -n "${AGE_RECIPIENT:-}" ] || lp_die "AGE_RECIPIENT is not set"
lp_check_recipient "$AGE_RECIPIENT"
OUT_DIR="${OUT_DIR:-out}"
command -v age >/dev/null || lp_die "age is not installed"
mkdir -p "$OUT_DIR"

WORK="$(mktemp -d)"
RESTORE_DIR="$WORK/restore"
cleanup() { lp_stop_pg "$RESTORE_DIR"; rm -rf "$WORK"; }
trap cleanup EXIT
PGBIN_DIR="$(lp_pgbin)"
PG_DUMP="$PGBIN_DIR/pg_dump"; [ -x "$PG_DUMP" ] || PG_DUMP="$(command -v pg_dump)"
PG_RESTORE="$PGBIN_DIR/pg_restore"; [ -x "$PG_RESTORE" ] || PG_RESTORE="$(command -v pg_restore)"

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
NAME="aegis-lp-backup-$STAMP"
mkdir -p "$WORK/$NAME"

SCHEMA_ARGS=(); for s in "${BACKUP_SCHEMAS[@]}"; do SCHEMA_ARGS+=(-n "$s"); done

lp_counts "$SOURCE_DB_URL" > "$WORK/before.tsv" 2>"$WORK/err" || { sed 's/postgres[^ ]*@[^ ]*/<db>/g' "$WORK/err" >&2; lp_die "could not count source rows"; }
lp_roles "$SOURCE_DB_URL" > "$WORK/$NAME/roles.txt" 2>/dev/null || lp_die "could not list roles"
SERVER_VERSION="$(psql -X -t -A "$SOURCE_DB_URL" -c 'show server_version' 2>/dev/null | head -1)"
"$PG_DUMP" --format=custom --compress=6 --no-publications --no-subscriptions \
  --quote-all-identifiers "${SCHEMA_ARGS[@]}" \
  --file "$WORK/$NAME/db.dump" "$SOURCE_DB_URL" 2>"$WORK/err" \
  || { sed 's/postgres[^ ]*@[^ ]*/<db>/g' "$WORK/err" >&2; lp_die "pg_dump failed"; }
lp_counts "$SOURCE_DB_URL" > "$WORK/after.tsv" 2>/dev/null || lp_die "could not recount source rows"

# --- restore check -----------------------------------------------------------
lp_start_pg "$RESTORE_DIR" "${LP_BACKUP_RESTORE_PORT:-55442}"
lp_prepare_restore_db "$ROOT" for-restore
lp_create_roles "$WORK/$NAME/roles.txt"
if ! "$PG_RESTORE" --no-owner --exit-on-error --single-transaction \
      -h "$LP_PG_HOST" -p "$LP_PG_PORT" -U postgres -d lp_test "$WORK/$NAME/db.dump" 2>"$WORK/restore.err"; then
  # pg_restore errors name objects, not data; still keep them short.
  head -c 2000 "$WORK/restore.err" >&2
  lp_die "restore check failed: the dump does not restore cleanly"
fi
lp_counts -h "$LP_PG_HOST" -p "$LP_PG_PORT" -U postgres -d lp_test > "$WORK/restored.tsv"
lp_compare_counts "$WORK/before.tsv" "$WORK/after.tsv" "$WORK/restored.tsv" \
  || lp_die "restore check failed: row counts do not match the source"
lp_stop_pg "$RESTORE_DIR"

# --- manifest (inside the encrypted file only) -------------------------------
TABLES="$(wc -l < "$WORK/restored.tsv" | tr -d ' ')"
{
  echo "{"
  echo "  \"format\": \"aegis-lp-backup/1\","
  echo "  \"created_at\": \"$STAMP\","
  echo "  \"schemas\": [\"lp\", \"public\"],"
  echo "  \"server_version\": \"${SERVER_VERSION:-unknown}\","
  echo "  \"pg_dump_version\": \"$("$PG_DUMP" --version | sed 's/"//g')\","
  echo "  \"dump_sha256\": \"$(lp_sha256 "$WORK/$NAME/db.dump")\","
  echo "  \"restore_check\": \"passed\","
  echo "  \"commit\": \"${GITHUB_SHA:-local}\","
  echo "  \"tables\": {"
  awk -F'\t' 'NR>1{printf ",\n"} {printf "    \"%s\": %s", $1, $2} END{printf "\n"}' "$WORK/restored.tsv"
  echo "  }"
  echo "}"
} > "$WORK/$NAME/manifest.json"

# --- encrypt ------------------------------------------------------------------
tar -C "$WORK" -cf - "$NAME" | age -r "$AGE_RECIPIENT" -o "$OUT_DIR/$NAME.tar.age"
rm -rf "${WORK:?}/$NAME"
( cd "$OUT_DIR" && printf '%s  %s\n' "$(lp_sha256 "$NAME.tar.age")" "$NAME.tar.age" > "$NAME.tar.age.sha256" )

SIZE="$(wc -c < "$OUT_DIR/$NAME.tar.age" | tr -d ' ')"
echo "backup ok: $NAME.tar.age ($SIZE bytes, $TABLES tables, restore check passed)"
[ -n "${GITHUB_OUTPUT:-}" ] && echo "name=$NAME" >> "$GITHUB_OUTPUT"
exit 0
