#!/usr/bin/env bash
# Monthly restore drill (lead machine PR-10, spec §12 "restore test monthly").
# Runs on Erekle's Mac, where the private key lives. Never needs production.
#
#   bash scripts/lp-backup/restore-drill.sh --file ~/Downloads/aegis-lp-backup-....zip \
#        [--identity ~/aegis-backup.key] [--target postgresql://...] [--keep]
#
# --file      the artifact zip from GitHub Actions, or the .tar.age inside it
# --identity  the age private key file (default ~/aegis-backup.key)
# --target    restore into this database instead of a throwaway local one
#             (for example a Supabase branch). Never the production project.
#             The lp and public schemas there are replaced.
# --keep      leave the throwaway local database running at the end
#
# Checks: ciphertext sha256 matches the .sha256 file (when present), the key
# opens it, the dump matches the manifest's sha256, the dump restores with no
# error, and every table has exactly the row count recorded the night it was
# made. Then deletes every plaintext copy. Exit 0 = drill passed.
set -euo pipefail
umask 077

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
# shellcheck source=lib.sh
. "$HERE/lib.sh"

FILE=""; IDENTITY="${AGE_IDENTITY_FILE:-$HOME/aegis-backup.key}"; TARGET=""; KEEP=0
while [ $# -gt 0 ]; do
  case "$1" in
    --file) FILE="$2"; shift 2;;
    --identity) IDENTITY="$2"; shift 2;;
    --target) TARGET="$2"; shift 2;;
    --keep) KEEP=1; shift;;
    -h|--help) sed -n '2,20p' "$0"; exit 0;;
    *) lp_die "unknown argument: $1";;
  esac
done
[ -n "$FILE" ] && [ -f "$FILE" ] || lp_die "--file is missing or not a file"
[ -f "$IDENTITY" ] || lp_die "identity file not found: $IDENTITY"
[ -n "$TARGET" ] && lp_refuse_prod_target "$TARGET"
command -v age >/dev/null || lp_die "age is not installed (Mac: brew install age)"

WORK="$(mktemp -d)"
DB_DIR="$WORK/db"
cleanup() {
  [ "$KEEP" = 1 ] || lp_stop_pg "$DB_DIR"
  rm -rf "$WORK/plain" "$WORK/in"
  [ "$KEEP" = 1 ] || rm -rf "$WORK"
}
trap cleanup EXIT
mkdir -p "$WORK/in" "$WORK/plain"

step() { printf '%-44s %s\n' "$1" "$2"; }

# 1. Unpack the artifact zip if given one.
case "$FILE" in
  *.zip) command -v unzip >/dev/null || lp_die "unzip not found"; unzip -q "$FILE" -d "$WORK/in";;
  *) cp "$FILE" "$WORK/in/"; [ -f "$FILE.sha256" ] && cp "$FILE.sha256" "$WORK/in/";;
esac
AGE_FILE="$(ls "$WORK"/in/*.tar.age 2>/dev/null | head -1)"
[ -n "$AGE_FILE" ] || lp_die "no .tar.age file found in $FILE"
SHA_FILE="$AGE_FILE.sha256"
if [ -f "$SHA_FILE" ]; then
  [ "$(cut -d' ' -f1 "$SHA_FILE")" = "$(lp_sha256 "$AGE_FILE")" ] || lp_die "ciphertext sha256 does not match (file damaged or replaced)"
  step "1. encrypted file intact (sha256)" "ok"
else
  step "1. encrypted file intact (sha256)" "skipped (no .sha256 file)"
fi

# 2. Decrypt.
age -d -i "$IDENTITY" "$AGE_FILE" 2>"$WORK/age.err" | tar -C "$WORK/plain" -xf - \
  || { cat "$WORK/age.err" >&2; lp_die "could not decrypt (wrong key, or the file is damaged)"; }
NAME_DIR="$(ls -d "$WORK"/plain/aegis-lp-backup-* 2>/dev/null | head -1)"
[ -n "$NAME_DIR" ] && [ -f "$NAME_DIR/db.dump" ] && [ -f "$NAME_DIR/manifest.json" ] || lp_die "decrypted archive is missing db.dump or manifest.json"
step "2. decrypted with your key" "ok ($(basename "$NAME_DIR"))"

# 3. Dump matches the manifest.
WANT_SHA="$(sed -n 's/.*"dump_sha256": "\([0-9a-f]*\)".*/\1/p' "$NAME_DIR/manifest.json")"
[ "$WANT_SHA" = "$(lp_sha256 "$NAME_DIR/db.dump")" ] || lp_die "db.dump does not match the manifest sha256"
step "3. dump matches manifest" "ok"

# 4. Restore.
PGBIN_DIR="$(lp_pgbin)"
PG_RESTORE="$PGBIN_DIR/pg_restore"; [ -x "$PG_RESTORE" ] || PG_RESTORE="$(command -v pg_restore)"
if [ -n "$TARGET" ]; then
  psql -X -q -v ON_ERROR_STOP=1 "$TARGET" -c 'drop schema if exists lp cascade; drop schema if exists public cascade;' >/dev/null
  "$PG_RESTORE" --no-owner --exit-on-error --single-transaction -d "$TARGET" "$NAME_DIR/db.dump" 2>"$WORK/restore.err" \
    || { head -c 4000 "$WORK/restore.err" >&2; lp_die "restore failed"; }
  CONN=("$TARGET")
else
  lp_start_pg "$DB_DIR" "${LP_BACKUP_DRILL_PORT:-55452}"
  lp_prepare_restore_db "$ROOT" for-restore
  [ -f "$NAME_DIR/roles.txt" ] && lp_create_roles "$NAME_DIR/roles.txt"
  "$PG_RESTORE" --no-owner --exit-on-error --single-transaction \
    -h "$LP_PG_HOST" -p "$LP_PG_PORT" -U postgres -d lp_test "$NAME_DIR/db.dump" 2>"$WORK/restore.err" \
    || { head -c 4000 "$WORK/restore.err" >&2; lp_die "restore failed"; }
  CONN=(-h "$LP_PG_HOST" -p "$LP_PG_PORT" -U postgres -d lp_test)
fi
step "4. restored with no error" "ok"

# 5. Exact counts against the manifest.
sed -n 's/^    "\([^"]*\)": \([0-9]*\),\{0,1\}$/\1\t\2/p' "$NAME_DIR/manifest.json" | sort > "$WORK/want.tsv"
cp "$WORK/want.tsv" "$WORK/want2.tsv"   # the compare reads "before" and "after" as two files
lp_counts "${CONN[@]}" > "$WORK/got.tsv"
RESULT="$(lp_compare_counts "$WORK/want.tsv" "$WORK/want2.tsv" "$WORK/got.tsv")" \
  || { echo "$RESULT"; lp_die "row counts differ from the night of the backup"; }
step "5. every table has its recorded row count" "ok ($RESULT)"

# 6. A few things that must hold in any good copy.
SANITY="$(psql -X -q -t -A -v ON_ERROR_STOP=1 "${CONN[@]}" <<'SQL'
set row_security = off;
select (select count(*) from lp.consent_text_versions
          where sha256 <> encode(extensions.digest(rendered_text, 'sha256'), 'hex'))
     + (select count(*) from unnest(array['retention_years','tpmo_counts']) k
         where not exists (select 1 from lp.app_config c where c.key = k));
SQL
)" || lp_die "sanity queries failed"
[ "$SANITY" = "0" ] || lp_die "sanity check failed (consent text hashes or app_config)"
step "6. consent text hashes + app_config present" "ok"

echo
echo "RESTORE DRILL PASSED $(date -u +%Y-%m-%dT%H:%MZ) for $(basename "$NAME_DIR")"
echo "Plaintext copies deleted.$([ "$KEEP" = 1 ] && [ -z "$TARGET" ] && echo " Local database left running: psql -h $LP_PG_HOST -p $LP_PG_PORT -U postgres lp_test")"
echo "Note: restored data has no Vault secrets. A real recovery also needs phone_pepper (same value as Vercel PHONE_HASH_PEPPER) re-entered in Supabase Vault."
