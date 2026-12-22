-- Minimal stand-ins for what Supabase provides, so the migrations can run on
-- a plain local Postgres. Only used by scripts/lp-db-test/run.sh.

create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;

-- Supabase keeps extensions in their own schema; mirror that so a function
-- that forgets `extensions` in its search_path fails here as it would there.
create schema extensions;
create extension pgcrypto with schema extensions;
alter database lp_test set search_path = "$user", public, extensions;

create schema auth;
create function auth.jwt() returns jsonb language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb;
$$;
create function auth.uid() returns uuid language sql stable as $$
  select nullif(auth.jwt() ->> 'sub', '')::uuid;
$$;
grant usage on schema auth to anon, authenticated, service_role;

create schema vault;
create table vault.decrypted_secrets (name text primary key, decrypted_secret text);
