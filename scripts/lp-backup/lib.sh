# Shared helpers for the lead-pipeline backup (lead machine PR-10).
# Sourced by backup.sh, restore-drill.sh and test.sh; not run on its own.
#
# Nothing here prints a table name with its row count, a row, or a
# connection string to stdout/stderr unless the caller asks for it
# (LP_BACKUP_VERBOSE=1, the drill on Erekle's Mac). The repository is
# public, so GitHub Actions logs are public.

PROD_REF="oofxhxsjfyuqegicczbu"   # production Supabase project (CLAUDE.md / G6)
BACKUP_SCHEMAS=(lp public)        # never auth, vault, storage, cron, net

lp_die() { echo "lp-backup: $*" >&2; exit 1; }

lp_pgbin() {
  local b
  b="${PGBIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
  if [ ! -x "$b/initdb" ]; then
    for c in /opt/homebrew/opt/postgresql@17/bin /usr/local/opt/postgresql@17/bin \
             /opt/homebrew/opt/postgresql@16/bin /usr/local/opt/postgresql@16/bin; do
      [ -x "$c/initdb" ] && { b="$c"; break; }
    done
  fi
  [ -x "$b/initdb" ] || b="$(dirname "$(command -v initdb 2>/dev/null || echo /nonexistent/initdb)")"
  [ -x "$b/initdb" ] || lp_die "Postgres server tools not found (initdb). Mac: brew install postgresql@17"
  echo "$b"
}

# Refuse any URL that points at the production project, for anything that
# writes. Reading production is the backup's job; writing to it never is.
lp_refuse_prod_target() {
  case "$1" in *"$PROD_REF"*) lp_die "refusing to restore into the production project ($PROD_REF)";; esac
}

lp_check_recipient() {
  case "$1" in
    age1pq1*|age1*) [[ "$1" =~ ^age1[0-9a-z]+$ ]] || lp_die "AGE_RECIPIENT is not an age public key";;
    *) lp_die "AGE_RECIPIENT must be an age public key (age1... or age1pq1...), not a private key";;
  esac
}

# Starts a throwaway local Postgres in $1 (a fresh temp dir). Sets LP_PG_HOST
# and LP_PG_PORT. Stop it with lp_stop_pg "$dir".
lp_start_pg() {
  local dir="$1" port="$2" bin
  bin="$(lp_pgbin)"
  LP_PGBIN="$bin"
  mkdir -p "$dir"
  LP_RUN_AS=()
  if [ "$(id -u)" = "0" ]; then
    # initdb refuses to run as root; use the postgres OS user, which must be
    # able to pass through the (private) parent directory.
    chmod o+x "$(dirname "$dir")" 2>/dev/null || true
    chown -R postgres "$dir" 2>/dev/null && LP_RUN_AS=(su postgres -s /bin/bash -c) || true
  fi
  _lp_run "'$bin/initdb' -D '$dir/data' -U postgres -A trust >/dev/null"
  _lp_run "'$bin/pg_ctl' -D '$dir/data' -o '-p $port -k $dir -c listen_addresses=' -l '$dir/log' -w start >/dev/null"
  LP_PG_HOST="$dir"; LP_PG_PORT="$port"
}
lp_stop_pg() {
  [ -n "${LP_PGBIN:-}" ] && _lp_run "'$LP_PGBIN/pg_ctl' -D '$1/data' -m immediate stop >/dev/null 2>&1" || true
}
_lp_run() { if [ ${#LP_RUN_AS[@]} -gt 0 ]; then "${LP_RUN_AS[@]}" "$*"; else bash -c "$*"; fi; }

lp_local_psql() { psql -X -q -v ON_ERROR_STOP=1 -h "$LP_PG_HOST" -p "$LP_PG_PORT" -U postgres "$@"; }

# Creates database lp_test with the Supabase stand-ins (roles, auth.uid(),
# extensions schema, vault table) the dump's grants and policies refer to.
lp_prepare_restore_db() {
  local root="$1"
  lp_local_psql -d postgres -c "create database lp_test" >/dev/null
  lp_local_psql -d lp_test -f "$root/scripts/lp-db-test/stubs.sql" >/dev/null
  # The dump carries its own CREATE SCHEMA public (and its grants).
  [ "${2:-}" = "for-restore" ] && lp_local_psql -d lp_test -c "drop schema public cascade" >/dev/null
  return 0
}

# Row count per table in the backed-up schemas, "schema.table<TAB>count",
# sorted. row_security=off makes a role that cannot see every row fail loudly
# instead of counting fewer rows. $@ = psql connection args.
lp_counts() {
  psql -X -q -t -A -F $'\t' -v ON_ERROR_STOP=1 "$@" <<'SQL'
set row_security = off;
select n.nspname || '.' || c.relname,
       (xpath('/row/c/text()',
              query_to_xml(format('select count(*) as c from %I.%I', n.nspname, c.relname),
                           false, true, '')))[1]::text::bigint
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where n.nspname in ('lp','public') and c.relkind in ('r','p')
 order by 1;
SQL
}

# Compares restored counts ($3) with the source counted just before ($1) and
# just after ($2) the dump. A table passes when its restored count lies
# between the two (rows can arrive while pg_dump runs). Prints only a
# summary; per-table lines only with LP_BACKUP_VERBOSE=1.
lp_compare_counts() {
  local before="$1" after="$2" restored="$3"
  awk -F'\t' -v verbose="${LP_BACKUP_VERBOSE:-0}" '
    FILENAME==ARGV[1] { b[$1]=$2; seen[$1]=1; next }
    FILENAME==ARGV[2] { a[$1]=$2; seen[$1]=1; next }
    { r[$1]=$2; seen[$1]=1 }
    END {
      bad=0; n=0
      for (t in seen) {
        n++
        if (!(t in b) || !(t in a) || !(t in r)) { bad++; if (verbose) print "MISSING " t; continue }
        lo = (b[t] < a[t]) ? b[t] : a[t]; hi = (b[t] < a[t]) ? a[t] : b[t]
        if (r[t] < lo || r[t] > hi) { bad++; if (verbose) print "MISMATCH " t " restored=" r[t] " source=" b[t] ".." a[t] }
        else if (verbose) print "ok " t " " r[t]
      }
      printf "%d tables compared, %d problem(s)\n", n, bad
      exit (bad > 0 || n == 0) ? 1 : 0
    }' "$before" "$after" "$restored"
}

# Role names (never passwords) the dump's grants refer to: every non-system
# role on the source. $@ = psql connection args.
lp_roles() {
  psql -X -q -t -A -v ON_ERROR_STOP=1 "$@" -c \
    "select rolname from pg_roles where rolname !~ '^pg_' and rolname not in ('postgres', current_user) order by 1"
}
# Creates each role in file $1 (one name per line) as NOLOGIN in lp_test, if missing.
lp_create_roles() {
  local name
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    lp_local_psql -d lp_test -v r="$name" >/dev/null <<'SQL'
select set_config('lp_backup.role', :'r', false);
do $$ begin
  if not exists (select 1 from pg_roles where rolname = current_setting('lp_backup.role')) then
    execute format('create role %I nologin', current_setting('lp_backup.role'));
  end if;
end $$;
SQL
  done < "$1"
}

lp_sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
