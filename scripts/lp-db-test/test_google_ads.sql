-- Lead pipeline PR-12 assertions: Google Ads offline conversions sent by the
-- server (Data Manager API). Mode switch (csv → api) behind the policy
-- check, claim/result in api mode, retry of a silent send (same transaction
-- id), 90-day limit, provider reference, CSV confirm refused in api mode,
-- replay, privileges, audit. Runs last, in the same database as the others.
\set QUIET on
set client_min_messages = notice;

-- ── privileges ───────────────────────────────────────────────────────────
set role anon;
select t.fails($$select lp.offline_mode()$$, '%permission denied%', 'anon cannot read the upload mode');
select t.fails($$select lp.agent_set_offline_mode('api', 'x')$$, '%permission denied%', 'anon cannot switch the upload mode');
reset role;
set role authenticated;
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal2"}';
select t.fails($$select lp.outbox_claim('google_offline')$$, '%permission denied%', 'the agent session cannot drain Google rows');
select t.fails($$select lp.offline_mode()$$, '%permission denied%', 'offline_mode is for the server');
set request.jwt.claims = '{"sub":"22222222-2222-2222-2222-222222222222","aal":"aal2"}';
select t.fails($$select lp.agent_offline_status()$$, '%not an admin%', 'non-agent cannot read the upload status');
select t.fails($$select lp.agent_set_offline_mode('api', 'google-ads-gclid-only-2026-12-30')$$, '%not an admin%',
  'non-agent cannot switch the upload mode');
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal1"}';
select t.fails($$select lp.agent_set_offline_mode('api', 'google-ads-gclid-only-2026-12-30')$$, '%not an admin%',
  'agent without the TOTP step: refused');
reset request.jwt.claims;
reset role;
set role service_role;
select t.fails($$select lp.agent_set_offline_mode('api', 'google-ads-gclid-only-2026-12-30')$$, '%permission denied%',
  'the server cannot switch the upload mode itself');
reset role;

-- ── default: the hand CSV (PR-08) ────────────────────────────────────────
select t.ok((select value->'google_offline'->>'mode' = 'csv' and (value->'google_offline'->>'max_age_days')::int = 90
               and value->'google_offline'->>'policy_version' = 'google-ads-gclid-only-2026-12-30'
               and value->'google_offline'->'events' = '["lead_submitted","lead_qualified","qualified_call","application_submitted"]'
               from lp.app_config where key = 'measurement'),
  'config: mode csv, 90 days, policy version, same four conversions');
set role service_role;
select t.ok(lp.offline_mode() = 'csv', 'starts in csv mode');
select t.fails($$select lp.outbox_claim('google_offline')$$, '%only ga4%mode is csv%', 'csv mode: the server sends no Google rows');
select t.fails($$select lp.outbox_claim('meta_capi')$$, '%PR-13%', 'meta_capi is still refused');
reset role;

-- Fixture: a real lead from a Google ad click.
set role service_role;
select lp.intake_lead(jsonb_set(t.payload('k-g-1', '{"phone":"+12017362001","email":"real-g1@example.com","is_test":false,
  "attribution":{"utm_source":"google","utm_campaign":"plan-ending","utm_content":"G01-H1","gclid":"GoOg-GcLiD-0012abcd"},
  "source_channel":"google"}'), '{consent,ip}', '"203.0.116.31"'));
reset role;
create temp table g as select (select id from lp.leads where intake_key = 'k-g-1') as gl;
grant select on g to authenticated, service_role;
select t.ok((select count(*) = 2 and bool_and(o.status = 'pending') from lp.event_outbox o join lp.events e on e.id = o.event_id
              where e.lead_id = (select gl from g) and o.destination = 'google_offline'),
  'fixture: two pending Google rows (lead + qualified lead)');

-- ── switching to api needs the policy check ──────────────────────────────
set role authenticated;
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal2"}';
select t.fails($$select lp.agent_set_offline_mode('api')$$, '%confirm the current policy check%', 'api without the policy confirmation: refused');
select t.fails($$select lp.agent_set_offline_mode('api', 'google-ads-gclid-only-2025-01-01')$$, '%confirm the current policy check%',
  'api with an old policy version: refused');
select t.fails($$select lp.agent_set_offline_mode('both', null)$$, '%csv or api%', 'unknown mode refused');
select t.ok(lp.agent_set_offline_mode('csv') = 'csv', 'csv → csv changes nothing');
reset request.jwt.claims;
reset role;
select t.ok(not exists (select 1 from lp.audit_log where action = 'offline_mode_set'), 'refusals and no-ops write no audit row');

update lp.app_config set value = jsonb_set(value, '{google_offline,enabled}', 'false') where key = 'measurement';
set role authenticated;
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal2"}';
select t.fails($$select lp.agent_set_offline_mode('api', 'google-ads-gclid-only-2026-12-30')$$, '%switched off%',
  'api refused while Google conversions are switched off');
reset request.jwt.claims;
reset role;
update lp.app_config set value = jsonb_set(value, '{google_offline,enabled}', 'true') where key = 'measurement';

set role authenticated;
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal2"}';
select t.ok(lp.agent_set_offline_mode('api', 'google-ads-gclid-only-2026-12-30') = 'api', 'agent + TOTP + policy version → api');
create temp table st as select lp.agent_offline_status() as r;
select t.fails($$select lp.agent_offline_mark_uploaded(array[gen_random_uuid()])$$, '%server uploads these rows now%',
  'api mode: the CSV confirm is refused (no double upload)');
reset request.jwt.claims;
reset role;
select t.ok((select r->>'mode' = 'api' and (r->'counts'->>'pending')::int >= 2 and r->>'policy_version' = 'google-ads-gclid-only-2026-12-30'
               and r::text !~ '(GcLiD|@|\+1[0-9]{10})' from st),
  'agent status: mode api, counts, no click ids or contact details');
select t.ok((select count(*) = 1 and bool_and(actor = 'agent' and detail->>'from' = 'csv' and detail->>'to' = 'api'
               and detail->>'policy_version' = 'google-ads-gclid-only-2026-12-30' and detail->>'by' = 'Erekle Niniashvili')
               from lp.audit_log where action = 'offline_mode_set'),
  'the switch is audited (from, to, policy version, who)');
select t.ok((select updated_by = 'agent:Erekle Niniashvili' from lp.app_config where key = 'measurement'), 'app_config records who switched it');

-- ── api mode: claim and result ───────────────────────────────────────────
set role service_role;
select t.ok(lp.offline_mode() = 'api', 'server sees api mode');
create temp table gc as select x from lp.outbox_claim('google_offline', 100) x;
reset role;
select t.ok((select count(*) >= 2 from gc)
            and not exists (select 1 from lp.event_outbox where destination = 'google_offline' and status = 'pending'),
  'claim takes every due Google row and marks it in flight');
select t.ok((select bool_and(array(select jsonb_object_keys(x->'payload') order by 1)
                             = array['conversion','currency','gclid','is_test','occurred_at','value']) from gc),
  'claimed payload is GCLID-only (no email, phone or hashed identifiers)');
select t.ok(not exists (select 1 from gc where (x->'payload'->>'is_test')::boolean),
  'test rows are never claimed (they stay skipped_policy: step 10)');
select t.ok(exists (select 1 from lp.event_outbox where destination = 'google_offline' and status = 'skipped_policy'),
  'the earlier test lead rows are still skipped_policy');
set role service_role;
select t.ok((select count(*) = 0 from lp.outbox_claim('google_offline', 100)), 'a row in flight is not claimed twice');
create temp table gr as
  select lp.outbox_result((x->>'id')::uuid, 'delivered', null, now(), 'req-7f3a9c.0001') as r from gc
   where x->'payload'->>'gclid' = 'GoOg-GcLiD-0012abcd';
reset role;
select t.ok((select count(*) = 2 and bool_and(r = 'delivered') from gr), 'delivered recorded');
select t.ok((select count(*) = 2 and bool_and(o.provider_ref = 'req-7f3a9c.0001' and o.delivered_at is not null)
               from lp.event_outbox o join lp.events e on e.id = o.event_id
              where e.lead_id = (select gl from g) and o.destination = 'google_offline'),
  'Google requestId stored on the row (provider_ref)');
-- Anything else claimed (earlier fixtures' rows) is closed as delivered too.
set role service_role;
select lp.outbox_result((x->>'id')::uuid, 'delivered') from gc where x->'payload'->>'gclid' <> 'GoOg-GcLiD-0012abcd';
reset role;

-- A reference with unsafe characters is dropped, never stored.
insert into lp.events(name, lead_id, occurred_at, props, is_test, idempotency_key)
values ('qualified_call', (select gl from g), now(), '{"line":"public","source_channel":"google"}', false, 'test-g-qc1');
set role service_role;
create temp table gc2 as select x from lp.outbox_claim('google_offline', 100) x;
select lp.outbox_result((x->>'id')::uuid, 'delivered', null, now(), 'bad ref <script>') from gc2;
reset role;
select t.ok((select count(*) = 1 and bool_and(o.status = 'delivered' and o.provider_ref is null)
               from lp.event_outbox o join lp.events e on e.id = o.event_id
              where e.idempotency_key = 'test-g-qc1' and o.destination = 'google_offline'),
  'an unsafe provider reference is not stored');

-- ── a send that never reported back is tried again (same transaction id) ─
insert into lp.events(name, lead_id, occurred_at, props, is_test, idempotency_key)
values ('application_submitted', (select gl from g), now(), '{"product_type_group":"PDP"}', false, 'test-g-as1');
set role service_role;
create temp table gc3 as select x from lp.outbox_claim('google_offline', 100) x;
reset role;
select t.ok((select count(*) = 1 and bool_and(x->'payload'->>'conversion' = 'application_submitted') from gc3),
  'application_submitted → one Google row');
update lp.event_outbox set next_attempt_at = now() - interval '20 minutes' where id = (select (x->>'id')::uuid from gc3);
set role service_role;
create temp table gc4 as select x from lp.outbox_claim('google_offline', 100) x;
reset role;
select t.ok((select count(*) = 1 and bool_and((x->>'id') = (select x->>'id' from gc3) and (x->>'attempt')::int = 2) from gc4),
  'silent send: claimed again with the same row id (the transaction id) and attempt 2, not dead');
select t.ok((select last_error like 'no result within 10 min; tried again%' from lp.event_outbox
              where id = (select (x->>'id')::uuid from gc4)),
  'the retry reason is recorded');

-- retry → backoff; invalid → dead
set role service_role;
select t.ok(lp.outbox_result((select (x->>'id')::uuid from gc4), 'retry', 'HTTP 503') = 'failed', 'a 5xx waits for the next try');
reset role;
select t.ok((select next_attempt_at > now() + interval '1 minute' and status = 'failed' from lp.event_outbox
              where id = (select (x->>'id')::uuid from gc4)), 'backoff: next try later (attempt 2 → 2 min)');
update lp.event_outbox set next_attempt_at = now() - interval '1 second' where id = (select (x->>'id')::uuid from gc4);
set role service_role;
create temp table gc5 as select x from lp.outbox_claim('google_offline', 100) x;
select t.ok(lp.outbox_result((select (x->>'id')::uuid from gc5), 'invalid', 'Google 400 INVALID_ARGUMENT events.0.adIdentifiers.gclid', now(), 'req-dead.1') = 'dead',
  'a 400 is dead at once');
reset role;
select t.ok((select status = 'dead' and provider_ref = 'req-dead.1' and last_error like 'Google 400%' from lp.event_outbox
              where id = (select (x->>'id')::uuid from gc5)),
  'dead row keeps the reason and Google''s requestId');

-- ── older than 90 days: dead, never sent ─────────────────────────────────
insert into lp.events(name, lead_id, occurred_at, props, is_test, idempotency_key)
values ('qualified_call', (select gl from g), now() - interval '100 days', '{"line":"public","source_channel":"google"}', false, 'test-g-old');
set role service_role;
select t.ok((select count(*) = 0 from lp.outbox_claim('google_offline', 100)), 'a 100-day-old conversion is not claimed');
reset role;
select t.ok((select o.status = 'dead' and o.last_error = 'older than 90 days: Google Ads no longer accepts it'
               from lp.event_outbox o join lp.events e on e.id = o.event_id
              where e.idempotency_key = 'test-g-old' and o.destination = 'google_offline'),
  'too old → dead with a plain reason');

-- ── replay in api mode, dead alert ───────────────────────────────────────
set role service_role;
create temp table da as select x from lp.outbox_dead_alerts() x;
reset role;
select t.ok(exists (select 1 from da where x->>'destination' = 'google_offline'), 'one dead-letter alert for Google Ads today');
set role authenticated;
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal2"}';
create temp table rp as select lp.agent_outbox_replay('google_offline') as n;
reset request.jwt.claims;
reset role;
select t.ok((select n >= 2 from rp) and not exists (select 1 from lp.event_outbox where destination = 'google_offline' and status = 'dead'),
  'api mode: dead Google rows back to waiting (agent, audited)');
select t.ok((select count(*) >= 1 from lp.audit_log where action = 'outbox_replay' and entity_id = 'google_offline'), 'replay audited');
-- The 100-day row dies again at the next claim (Google would refuse it).
set role service_role;
create temp table gc6 as select x from lp.outbox_claim('google_offline', 100) x;
reset role;
select t.ok(not exists (select 1 from gc6 x join lp.event_outbox o on o.id = (x.x->>'id')::uuid
                          join lp.events e on e.id = o.event_id where e.idempotency_key = 'test-g-old'),
  'replayed too-old row is not sent');
set role service_role;
select lp.outbox_result((x->>'id')::uuid, 'delivered') from gc6;
reset role;

-- ── back to the file ─────────────────────────────────────────────────────
set role authenticated;
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal2"}';
select t.ok(lp.agent_set_offline_mode('csv') = 'csv', 'agent switches back to the file (no policy step needed)');
select t.fails($$select lp.agent_outbox_replay('google_offline')$$, '%only ga4%mode is csv%', 'csv mode: no Google replay');
select t.fails($$select lp.agent_outbox_replay('meta_capi')$$, '%only ga4 and google_offline%', 'meta_capi replay refused');
reset request.jwt.claims;
reset role;
set role service_role;
select t.fails($$select lp.outbox_claim('google_offline')$$, '%only ga4%mode is csv%', 'csv again: the server stops sending');
reset role;
select t.ok((select count(*) = 2 from lp.audit_log where action = 'offline_mode_set'), 'both switches audited');

-- GA4 behaviour unchanged: a silent GA4 send is still dead, not resent.
insert into lp.events(name, lead_id, occurred_at, props, is_test, idempotency_key)
values ('qualified_call', (select gl from g), now(), '{"line":"public","source_channel":"google"}', false, 'test-g-qc2');
set role service_role;
create temp table ga as select x from lp.outbox_claim('ga4', 100) x;
reset role;
update lp.event_outbox set next_attempt_at = now() - interval '20 minutes' where id in (select (x->>'id')::uuid from ga);
set role service_role;
select t.ok((select count(*) = 0 from lp.outbox_claim('ga4', 100)), 'GA4: silent send not claimed again');
reset role;
select t.ok((select bool_and(status = 'dead' and last_error like '%not resent%') from lp.event_outbox
              where id in (select (x->>'id')::uuid from ga)),
  'GA4: silent send still dead (GA4 has no dedupe)');

select t.ok(true, 'ALL LP GOOGLE ADS TESTS PASSED');
