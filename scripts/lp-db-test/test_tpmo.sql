-- Lead pipeline PR-05 assertions: lp.app_config TPMO mirror.
-- Runs after test.sql / test_intake.sql in the same database (t.ok/t.fails exist).
\set QUIET on
set client_min_messages = notice;

-- ── privileges ───────────────────────────────────────────────────────────
set role anon;
select t.fails($$select lp.sync_tpmo_config('{}', '{}', 'x')$$, '%permission denied%', 'anon cannot sync tpmo config');
reset role;
set role authenticated;
select t.fails($$select lp.sync_tpmo_config('{}', '{}', 'x')$$, '%permission denied%', 'authenticated cannot sync tpmo config');
select t.fails($$select lp.tpmo_disclaimer_en('bergen-nj')$$, '%permission denied%', 'authenticated cannot call tpmo_disclaimer_en');
reset role;

-- ── seed ─────────────────────────────────────────────────────────────────
select t.ok((select value->'hudson-nj'->>'count_date' = '2026-11-17' from lp.app_config where key = 'tpmo_counts'),
  'seed fixes the PR-01 Hudson count date (2026-11-17, as lib/site.ts)');
select t.ok((select jsonb_typeof(value->'kings-ny') = 'null' from lp.app_config where key = 'tpmo_counts'),
  'area without a recount is null');
select t.ok((select count(*) = 1 from lp.audit_log where action = 'tpmo_config_sync'), 'seed wrote one audit row');

-- ── rendering (acceptance step 4, database side) ─────────────────────────
create temp table base as select value as c from lp.app_config where key = 'tpmo_counts';
create temp table basetext as select value as t from lp.app_config where key = 'tpmo_disclaimer_text';
grant select on base, basetext to service_role;
set role service_role;
create temp table r as select
  lp.tpmo_disclaimer_en('bergen-nj') as bergen,
  lp.tpmo_disclaimer_en(null) as dflt,
  lp.tpmo_disclaimer_en('bergen-nj', true) as named,
  lp.tpmo_disclaimer_en('hudson-nj') as hudson,
  lp.tpmo_disclaimer_en('kings-ny') as kings;
reset role;
select t.ok((select bergen = 'Aegis Sage is not connected with or endorsed by the United States government or the federal Medicare program. '
  || 'We do not offer every plan available in your area. Currently we represent ' || (select c->'bergen-nj'->>'orgs' from base)
  || ' organizations which offer ' || (select c->'bergen-nj'->>'products' from base)
  || ' products in your area. Please contact Medicare.gov or 1-800-MEDICARE to get information on all of your options. TTY users can call 1-877-486-2048.' from r),
  'bergen: exact CMS wording with the configured counts');
select t.ok((select dflt = bergen from r), 'no area → fallback area, "in your area"');
select t.ok((select named like '%products in Bergen County, NJ.%' from r), 'named scope (answer pages) → "in Bergen County, NJ"');
select t.ok((select hudson like '%represent ' || (select c->'hudson-nj'->>'orgs' from base) || ' organizations which offer '
  || (select c->'hudson-nj'->>'products' from base) || ' products in your area.%' from r), 'hudson: its own counts');
select t.ok((select kings like '%products in Bergen County, NJ.%' and kings not like '%in your area. Please%' from r),
  'kings (no recount) → Bergen figures, never implied for Brooklyn');
select t.ok((select bergen !~ '\mSHIP\M' from r), 'no SHIP referral');
set role service_role;
select t.fails($$select lp.tpmo_disclaimer_en('cook-il')$$, '%unknown tpmo area%', 'unknown area refused');
reset role;

-- ── validation refusals (nothing written) ────────────────────────────────
set role service_role;
select t.fails($$select lp.sync_tpmo_config((select c from base) || '{"bergen-nj":{"orgs":0,"products":37,"count_date":"2026-11-26","source":"Sunfire","recheck":"2027-10-01"}}', (select t from basetext), 'x')$$,
  '%above zero%', 'zero count refused');
select t.fails($$select lp.sync_tpmo_config((select c from base) || '{"bergen-nj":{"orgs":"5","products":37,"count_date":"2026-11-26","source":"Sunfire","recheck":"2027-10-01"}}', (select t from basetext), 'x')$$,
  '%above zero%', 'count as text refused');
select t.fails($$select lp.sync_tpmo_config((select c from base) || '{"bergen-nj":{"orgs":5,"products":37,"source":"Sunfire","recheck":"2027-10-01"}}', (select t from basetext), 'x')$$,
  '%needs exactly%', 'missing count_date refused');
select t.fails($$select lp.sync_tpmo_config((select c from base) || '{"bergen-nj":{"orgs":5,"products":37,"count_date":"2099-01-01","source":"Sunfire","recheck":"2099-10-01"}}', (select t from basetext), 'x')$$,
  '%future%', 'future count date refused');
select t.fails($$select lp.sync_tpmo_config((select c from base) || '{"bergen-nj":{"orgs":5,"products":37,"count_date":"2026-11-26","source":"estimate from last year","recheck":"2027-10-01"}}', (select t from basetext), 'x')$$,
  '%dated recount%', 'estimate/placeholder source refused');
select t.fails($$select lp.sync_tpmo_config((select c from base) || '{"bergen-nj":{"orgs":5,"products":37,"count_date":"2026-11-26","source":"Sunfire","recheck":"2028-10-01"}}', (select t from basetext), 'x')$$,
  '%October 1 after%', 'wrong recheck date refused');
select t.fails($$select lp.sync_tpmo_config((select c from base) || '{"cook-il":null}', (select t from basetext), 'x')$$,
  '%NJ/NY/PA%', 'area outside NJ/NY/PA refused');
select t.fails($$select lp.sync_tpmo_config((select c from base), (select t from basetext) || '{"en_generic":"Please contact Medicare.gov or 1-800-MEDICARE to get information on all of your options. Or your local SHIP."}', 'x')$$,
  '%SHIP%', 'SHIP wording refused');
select t.fails($$select lp.sync_tpmo_config((select c from base), (select t from basetext) || '{"en_counted":"We represent {orgs} organizations."}', 'x')$$,
  '%required part%', 'counted text without the CMS sentence refused');
select t.fails($$select lp.sync_tpmo_config((select c from base), (select t from basetext), '')$$,
  '%source%', 'missing source refused');
reset role;
select t.ok((select count(*) = 1 from lp.audit_log where action = 'tpmo_config_sync'), 'refusals wrote nothing');

-- ── idempotent; a recount writes once, audited ───────────────────────────
set role service_role;
create temp table s1 as select lp.sync_tpmo_config((select c from base), (select t from basetext), 'commit:same') as r;
reset role;
select t.ok((select (r->>'changed')::boolean = false from s1), 'same values → changed:false');
select t.ok((select count(*) = 1 from lp.audit_log where action = 'tpmo_config_sync'), 'no-op sync writes no audit row');

set role service_role;
create temp table s2 as select lp.sync_tpmo_config(
  (select c from base) || '{"bergen-nj":{"orgs":5,"products":36,"count_date":"2026-12-21","source":"Sunfire, plan year 2027, ZIP 07020","recheck":"2027-10-01"}}',
  (select t from basetext), 'commit:abc123') as r;
create temp table r2 as select lp.tpmo_disclaimer_en('bergen-nj') as bergen;
reset role;
select t.ok((select (r->>'changed')::boolean from s2), 'recount → changed:true');
select t.ok((select bergen like '%represent 5 organizations which offer 36 products in your area.%' from r2), 'renderer follows the recount');
select t.ok((select count(*) = 1 from lp.audit_log where action = 'tpmo_config_sync' and detail->>'source' = 'commit:abc123'
             and detail->'before'->'bergen-nj'->>'products' = (select c->'bergen-nj'->>'products' from base)
             and detail->'after'->'bergen-nj'->>'products' = '36'), 'recount audited with before and after');
select t.ok((select updated_by = 'sync:commit:abc123' from lp.app_config where key = 'tpmo_counts'), 'updated_by names the commit');

select t.ok(true, 'ALL LP TPMO TESTS PASSED');
