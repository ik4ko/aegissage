-- Lead pipeline PR-09 assertions: the acceptance run functions and the spend
-- gate (experiments.acceptance_test_passed_at, campaigns ENABLED).
-- Runs last, after every other test file, in the same database.
\set QUIET on
set client_min_messages = notice;

insert into vault.decrypted_secrets values ('phone_pepper', 'test-pepper')
  on conflict (name) do update set decrypted_secret = excluded.decrypted_secret;

-- ── privileges ───────────────────────────────────────────────────────────
set role anon;
select t.fails($$select lp.acceptance_begin('https://x.vercel.app', null, 'lp-consent-en-2026-12-v1', 'x')$$,
  '%permission denied%', 'anon cannot open an acceptance run');
reset role;
set role authenticated;
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal2"}';
select t.fails($$select lp.acceptance_begin('https://x.vercel.app', null, 'lp-consent-en-2026-12-v1', 'x')$$,
  '%permission denied%', 'even the agent session cannot open a run (script only, service role)');
select t.fails($$select lp.acceptance_finish(gen_random_uuid(), '{}')$$, '%permission denied%',
  'the agent session cannot close a run');
reset request.jwt.claims;
reset role;

-- ── preconditions ────────────────────────────────────────────────────────
set role service_role;
select t.fails($$select lp.acceptance_begin('https://x.vercel.app', null, 'lp-consent-en-2026-12-v1', repeat('0', 64))$$,
  '%different consent wording%', 'begin refuses when the site shows other wording than the approved text');
select t.fails($$select lp.acceptance_begin('https://x.vercel.app', null, 'no-such-text', repeat('0', 64))$$,
  '%not approved yet%', 'begin refuses an unknown / unapproved consent text');
reset role;
delete from vault.decrypted_secrets where name = 'phone_pepper';
set role service_role;
select t.fails(format($$select lp.acceptance_begin('https://x.vercel.app', null, 'lp-consent-en-2026-12-v1', %L)$$, :'v1_sha'),
  '%phone_pepper is missing%', 'begin refuses without the phone pepper');
reset role;
insert into vault.decrypted_secrets values ('phone_pepper', 'test-pepper');

-- ── the gate before any pass ─────────────────────────────────────────────
select t.fails($$update lp.experiments set acceptance_test_passed_at = now() where id = 'EXP-100-TEST'$$,
  '%only by lp.acceptance_finish%', 'acceptance_test_passed_at cannot be set by hand, even by the owner');
select t.fails($$update lp.experiments set status = 'running', start_date = current_date where id = 'EXP-100-TEST'$$,
  '%no passed acceptance run%', 'the $100 test cannot start without a passed run');
select t.fails($$insert into lp.campaigns(id, platform, name, geo, daily_budget, budget_approved_by, budget_approved_at, status)
                 values ('c-1', 'meta', 'Plan ending NJ', array['NJ'], 10, 'Erekle Niniashvili', now(), 'ENABLED')$$,
  '%no passed acceptance run%', 'a campaign cannot be ENABLED before the acceptance run passes');
insert into lp.campaigns(id, platform, name, geo, daily_budget, budget_approved_by, budget_approved_at, status)
values ('c-1', 'meta', 'Plan ending NJ', array['NJ'], 10, 'Erekle Niniashvili', now(), 'PAUSED');
select t.fails($$update lp.campaigns set status = 'active' where id = 'c-1'$$, '%no passed acceptance run%',
  'a paused campaign cannot be switched on before the run passes');

-- ── a full run (the script's calls, with the router / GA4 / report simulated) ──
set role service_role;
create temp table run1 as
  select lp.acceptance_begin('https://aegissage-git-pr-09.vercel.app/', 'abc1234def', 'lp-consent-en-2026-12-v1', :'v1_sha') as b;
reset role;
grant select on run1 to service_role, authenticated;
select t.ok((select b->>'phone' ~ '^\+1(201|551|973|862)55501[0-9]{2}$' from run1), 'begin picks a fictional 555-01xx number');
select t.ok((select not exists (select 1 from lp.leads where phone_e164 = (select b->>'phone' from run1))),
  'the number has never been used by a lead (so the test lead is not a duplicate)');
select t.ok((select base_url = 'https://aegissage-git-pr-09.vercel.app' and finished_at is null
             from lp.acceptance_runs where id = (select (b->>'run_id')::uuid from run1)), 'run opened, trailing slash dropped');

set role service_role;
create temp table chk0 as select lp.acceptance_check((select (b->>'run_id')::uuid from run1)) as c;
reset role;
select t.ok((select c->'lead' = 'null'::jsonb from chk0), 'check before the form: no lead yet');

-- step 1: the form (as /api/intake builds it), run id = intake key
set role service_role;
select lp.intake_lead(t.payload((select b->>'run_id' from run1), jsonb_build_object(
  'phone', (select b->>'phone' from run1), 'email', 'contact@aegissage.com', 'source_channel', 'acceptance',
  'attribution', '{"utm_source":"acceptance","utm_medium":"cpc","utm_campaign":"acceptance","gclid":"TeSt-acceptance-0123abcd"}'::jsonb,
  'consent', (t.payload('x')->'consent') || '{"channels":["call","text","email"],"ip":"198.51.100.90"}')));
reset role;
create temp table acc as select
  (select (b->>'run_id')::uuid from run1) as run,
  (select id from lp.leads where intake_key = (select b->>'run_id' from run1)) as lead;
grant select on acc to service_role, authenticated;

-- simulate the router (agent email + push recorded as sent at once)
set role service_role;
select lp.router_claim('agent_email', (select lead from acc));
select lp.router_record('agent_email', (select lead from acc), 'sent', 'resend', 'm-1');
select lp.router_claim('push_1', (select lead from acc));
select lp.router_record('push_1', (select lead from acc), 'sent', 'ntfy', 'n-1');
create temp table chk1 as select lp.acceptance_check((select run from acc)) as c;
reset role;
select t.ok((select (c->'steps'->'2'->>'ok')::boolean from chk1), 'step 2: one consent row, approved hash, ip/ua/url');
select t.ok((select (c->'steps'->'5'->>'ok')::boolean from chk1), 'step 5: grade + lead_submitted + lead_qualified');
select t.ok((select (c->'steps'->'6'->>'ok')::boolean from chk1), 'step 6 (db half): email + push recorded within 10 s');
select t.ok((select not (c->'steps'->'7'->>'ok')::boolean from chk1), 'step 7 not yet: no Call tap');
select t.ok((select not (c->'steps'->'11'->>'ok')::boolean from chk1), 'step 11 not yet: no report email');
select t.ok((select c->'steps'->'4'->'tpmo_counts' is not null from chk1), 'step 4: the TPMO mirror is returned for comparison');
select t.ok((select c::text !~ '\+1[0-9]{3}55501' and c::text !~ 'contact@' from chk1), 'check output carries no phone or email');

-- step 7: the Call tap row the agent page writes (agent_call_attempt is
-- covered in test_router.sql; here the clock may be in quiet hours)
insert into lp.contact_events(lead_id, channel, direction, purpose, consent_check_result, provider, outcome, idempotency_key)
values ((select lead from acc), 'call', 'outbound', 'first_attempt', '{"allowed":true,"reason":"ok_test","test":true}',
        'agent_phone', null, 'call:' || gen_random_uuid());

-- step 8
set role service_role;
create temp table q8 as select lp.acceptance_quiet_hours((select run from acc)) as q;
reset role;
select t.ok((select (q->>'ok')::boolean and q->'gate'->>'reason' = 'quiet_hours' from q8), 'step 8: can_contact at 22:00 ET = quiet_hours');

-- step 9 (twice: idempotent)
set role service_role;
create temp table s9 as select lp.acceptance_suppress((select run from acc)) as s;
select lp.acceptance_suppress((select run from acc));
reset role;
select t.ok((select (s->>'ok')::boolean from s9), 'step 9: after suppression can_contact = suppressed');
select t.ok((select count(*) = 1 from lp.suppression_list where source_ref = 'acceptance:' || (select run from acc)),
  'step 9: one suppression row, on the fictional number only');
select t.ok((select email_hash is null and channel = 'all' from lp.suppression_list where source_ref = 'acceptance:' || (select run from acc)),
  'step 9: the email address is never suppressed (it is Aegis Sage''s own)');

-- step 10: drain GA4 (validation endpoint answered valid)
create temp table mine as select o.id from lp.event_outbox o join lp.events e on e.id = o.event_id
                          where e.lead_id = (select lead from acc) and o.destination = 'ga4';
grant select on mine to service_role;
set role service_role;
create temp table claimed as select lp.outbox_claim('ga4', 100) as r;
select lp.outbox_result((r->>'id')::uuid, 'delivered') from claimed
 where (r->>'id')::uuid in (select id from mine);
-- step 11: the forced report went out
select lp.job_claim('daily-report-now:2026-12-28T1000-acc');
select lp.job_record('daily-report-now:2026-12-28T1000-acc', 'sent', 'r-1');
create temp table chk2 as select lp.acceptance_check((select run from acc)) as c;
reset role;
select t.ok((select (c->'steps'->'7'->>'ok')::boolean from chk2), 'step 7: allowed Call tap recorded');
select t.ok((select (c->'steps'->'9'->>'ok')::boolean from chk2), 'step 9 seen by check');
select t.ok((select (c->'steps'->'10'->>'ok')::boolean from chk2), 'step 10: GA4 delivered (test), Google offline built and skipped');
select t.ok((select jsonb_array_length(c->'steps'->'10'->'google_offline') >= 2
               and c->'steps'->'10'->'google_offline'->0->'gclid' is null from chk2),
  'step 10: offline rows reported without the gclid');
select t.ok((select (c->'steps'->'11'->>'ok')::boolean from chk2), 'step 11: report counts leave the test lead out; email sent');

-- step 12 (probe leaves the row untouched)
set role service_role;
create temp table p12 as select lp.acceptance_append_only_probe((select run from acc)) as p;
reset role;
select t.ok((select (p->>'ok')::boolean and p->>'sqlstate' = 'P0001' from p12), 'step 12: UPDATE consent_records raises P0001');

-- finish: client steps 1, 3, 4, 6 ok
set role service_role;
create temp table fin as select lp.acceptance_finish((select run from acc), '{
  "1":{"ok":true,"detail":"POST /api/intake 200"},
  "3":{"ok":true,"detail":"4 pages, 12 boxes, none checked"},
  "4":{"ok":true,"detail":"4 pages carry the disclaimer"},
  "6":{"ok":true,"detail":"ntfy push 2 s after the lead"},
  "8":{"ok":false,"detail":"the client cannot override a database step"}}') as f;
reset role;
select t.ok((select (f->>'passed')::boolean from fin), 'all 12 steps green → passed');
select t.ok((select (f->'steps'->'8'->>'ok')::boolean from fin), 'database steps are re-checked, client values for them ignored');
select t.ok((select acceptance_test_passed_at is not null and status = 'draft' from lp.experiments where id = 'EXP-100-TEST'),
  'pass sets acceptance_test_passed_at; EXP-100-TEST blocked_acceptance → draft (not started: G3)');
select t.ok((select passed and finished_at is not null and jsonb_typeof(steps) = 'object'
             from lp.acceptance_runs where id = (select run from acc)), 'run closed and stored');
select t.ok((select count(*) = 1 from lp.audit_log where action = 'acceptance_passed' and entity_id = (select run from acc)::text),
  'one audit row for the pass');
set role service_role;
select t.fails(format($$select lp.acceptance_finish(%L, '{}')$$, (select run from acc)), '%already closed%', 'a run closes once');
select t.fails(format($$select lp.acceptance_suppress(%L)$$, (select run from acc)), '%closed%', 'a closed run writes nothing more');
reset role;
select t.fails(format($$update lp.acceptance_runs set passed = false where id = %L$$, (select run from acc)), '%closed (frozen)%',
  'a closed run is frozen');
select t.fails(format($$delete from lp.acceptance_runs where id = %L$$, (select run from acc)), '%kept%', 'runs are never deleted');

-- ── after the pass ───────────────────────────────────────────────────────
update lp.campaigns set status = 'ENABLED' where id = 'c-1';
select t.ok((select status = 'ENABLED' from lp.campaigns where id = 'c-1'), 'after the pass a campaign may be ENABLED (G3 still decides)');
update lp.experiments set status = 'running', start_date = current_date where id = 'EXP-100-TEST';
select t.ok((select status = 'running' from lp.experiments where id = 'EXP-100-TEST'), 'after the pass the test may start');
update lp.experiments set status = 'draft', start_date = null where id = 'EXP-100-TEST';

-- ── a failing run changes nothing ────────────────────────────────────────
create temp table passed_at as select acceptance_test_passed_at a from lp.experiments where id = 'EXP-100-TEST';
set role service_role;
create temp table run2 as
  select lp.acceptance_begin('https://x.vercel.app', null, 'lp-consent-en-2026-12-v1', :'v1_sha') as b;
create temp table fin2 as select lp.acceptance_finish((select (b->>'run_id')::uuid from run2),
  '{"1":{"ok":true},"3":{"ok":true},"4":{"ok":true},"6":{"ok":true}}') as f;
reset role;
select t.ok((select not (f->>'passed')::boolean and f->'steps'->'1'->>'detail' ~ 'no lead' from fin2),
  'a run with no stored lead fails');
select t.ok((select acceptance_test_passed_at = (select a from passed_at) from lp.experiments where id = 'EXP-100-TEST'),
  'a failed run leaves the earlier pass as it was');
select t.ok((select count(*) = 1 from lp.audit_log where action = 'acceptance_failed'), 'the failed run is audited');
select t.ok((select (select b->>'phone' from run2) <> (select b->>'phone' from run1)), 'each run gets its own number');

-- ── a run cannot be pointed at a real lead ───────────────────────────────
set role service_role;
create temp table run3 as
  select lp.acceptance_begin('https://x.vercel.app', null, 'lp-consent-en-2026-12-v1', :'v1_sha') as b;
select lp.intake_lead(t.payload((select b->>'run_id' from run3), '{"phone":"+12015552399","email":null,"is_test":false,
  "consent":{"channels":["call"],"text_version_id":"lp-consent-en-2026-12-v1","source":"web_form","ip":"192.0.2.77","user_agent":"UA","page_url":"https://www.aegissage.com/x","checkbox_default_unchecked":true}}'
  ::jsonb || jsonb_build_object('consent', (t.payload('x')->'consent') || '{"channels":["call"],"ip":"192.0.2.77"}')));
select t.fails(format($$select lp.acceptance_suppress(%L)$$, (select b->>'run_id' from run3)), '%not its test lead%',
  'suppress refuses a run whose lead is not its test lead');
select t.fails(format($$select lp.acceptance_append_only_probe(%L)$$, (select b->>'run_id' from run3)), '%not its test lead%',
  'the probe refuses a real lead');
reset role;
select t.ok((select count(*) = 0 from lp.suppression_list where source_ref = 'acceptance:' || (select b->>'run_id' from run3)),
  'nothing was suppressed for the real lead');

-- ── no lp function open beyond the API list ──────────────────────────────
select t.ok((select count(*) = 0 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
             where n.nspname = 'lp' and p.proname like 'acceptance%'
               and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute'))),
  'acceptance functions are closed to anon and authenticated');
select t.ok((select not has_function_privilege('service_role', 'lp.acceptance_lead(uuid)', 'execute')),
  'the internal helper acceptance_lead is not callable from the API');
