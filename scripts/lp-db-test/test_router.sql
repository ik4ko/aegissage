-- Lead pipeline PR-06 assertions: router, staffed hours, agent Call tap,
-- suppression, auto-reply gate, function privileges. Runs after test.sql,
-- test_intake.sql and test_tpmo.sql in the same database.
\set QUIET on
set client_min_messages = notice;

-- ── privileges (the PR-06 fix) ───────────────────────────────────────────
set role authenticated;
set request.jwt.claims = '{"sub":"22222222-2222-2222-2222-222222222222","aal":"aal2"}';  -- signed in, not the agent
select t.fails($$select lp.redact_lead(gen_random_uuid(), gen_random_uuid())$$, '%permission denied%',
  'a signed-in non-agent can no longer call lp.redact_lead');
select t.fails($$select lp.hash_phone('+12015550100')$$, '%permission denied%',
  'a signed-in non-agent can no longer use lp.hash_phone as a phone-hash oracle');
select t.fails($$select lp.can_contact(gen_random_uuid(), 'call', 'first_attempt')$$, '%permission denied%',
  'a signed-in non-agent cannot probe lp.can_contact');
select t.fails($$select lp.router_due()$$, '%permission denied%', 'authenticated cannot read the router list');
select t.fails($$select lp.agent_lead(gen_random_uuid())$$, '%not an admin%', 'non-agent: agent_lead refused');
select t.fails($$select lp.agent_queue()$$, '%not an admin%', 'non-agent: agent_queue refused');
select t.fails($$select lp.agent_call_attempt(gen_random_uuid(), gen_random_uuid()::text)$$, '%not an admin%',
  'non-agent: Call tap refused');
select t.fails($$select lp.approve_auto_ack('ack-en-v1', repeat('a', 64))$$, '%not an admin%',
  'non-agent: cannot turn on the auto-reply');
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal1"}';
select t.fails($$select lp.agent_queue()$$, '%not an admin%', 'agent without the TOTP step: refused');
reset request.jwt.claims;
reset role;
set role anon;
select t.fails($$select lp.agent_queue()$$, '%permission denied%', 'anon: nothing');
reset role;
set role service_role;
select t.fails($$select lp.redact_lead(gen_random_uuid(), gen_random_uuid())$$, '%permission denied%',
  'service role cannot redact either (agent-run SQL only)');
select t.fails($$select lp.agent_call_attempt(gen_random_uuid(), gen_random_uuid()::text)$$, '%permission denied%',
  'service role cannot fake an agent Call tap');
reset role;

-- ── staffed hours (Mon–Fri 09:00–18:00 ET from app_config) ───────────────
select t.ok(lp.in_staffed_hours('2026-12-21 10:00 America/New_York'), 'Monday 10:00 ET is staffed');
select t.ok(not lp.in_staffed_hours('2026-12-21 18:00 America/New_York'), 'Monday 18:00 ET is closed (end exclusive)');
select t.ok(not lp.in_staffed_hours('2026-12-26 12:00 America/New_York'), 'Saturday is closed');
select t.ok(lp.next_staffed_start('2026-12-26 12:00 America/New_York') = '2026-12-28 09:00 America/New_York',
  'Saturday noon → Monday 09:00 ET');
select t.ok(lp.next_staffed_start('2026-12-21 10:00 America/New_York') = '2026-12-21 10:00 America/New_York',
  'inside staffed hours → now');
select t.ok(lp.next_staffed_start('2026-12-21 20:00 America/New_York') = '2026-12-22 09:00 America/New_York',
  'Monday 20:00 → Tuesday 09:00 ET');
update lp.app_config set value = jsonb_set(value, '{holidays}', '["2026-12-28"]') where key = 'staffed_hours';
select t.ok(lp.next_staffed_start('2026-12-26 12:00 America/New_York') = '2026-12-29 09:00 America/New_York',
  'a listed holiday is skipped');
update lp.app_config set value = jsonb_set(value, '{holidays}', '[]') where key = 'staffed_hours';

-- ── fixtures: one test A lead, one real-looking B lead ───────────────────
set role service_role;
select lp.intake_lead(t.payload('k-r-a', '{"phone":"+12015550160","email":"test-a@aegissage.com"}'));
select lp.intake_lead(t.payload('k-r-b', jsonb_build_object('phone', '+12015552345', 'email', 'b.person@example.com',
  'is_test', false, 'lead_grade', 'B', 'need_category', 'new_to_medicare',
  'consent', (t.payload('x')->'consent') || '{"ip":"192.0.2.44"}')));
reset role;
create temp table ids as select
  (select id from lp.leads where intake_key = 'k-r-a') as a,
  (select id from lp.leads where intake_key = 'k-r-b') as b;
grant select on ids to service_role, authenticated;
select t.ok((select not is_test and lead_grade = 'B' and fraud_score = 0 and is_duplicate_of is null
             from lp.leads where id = (select b from ids)), 'fixture B: real, grade B, clean');
-- Both arrive Monday 20:00 ET (after hours).
update lp.leads set created_at = '2026-12-21 20:00 America/New_York' where id in ((select a from ids), (select b from ids));

create function t.due(p_now timestamptz, p_lead uuid, p_sha text default null) returns text[]
language sql security definer as $$
  select coalesce(array_agg(r->>'action' order by r->>'action'), '{}') from lp.router_due(p_now, p_lead, p_sha) r;
$$;

-- ── router_due timing ────────────────────────────────────────────────────
select t.ok(t.due('2026-12-21 20:00:30 America/New_York', (select b from ids)) = array['agent_email'],
  'after hours: agent email at once, no push yet, no auto-reply (not approved)');
select t.ok(t.due('2026-12-22 08:54 America/New_York', (select b from ids)) = array['agent_email'],
  'still no push at 08:54');
select t.ok(t.due('2026-12-22 08:55 America/New_York', (select b from ids)) = array['agent_email','push_1'],
  'first push at 08:55 ET, five minutes before opening (spec §6.7)');
select t.ok(t.due('2026-12-21 20:00:30 America/New_York', (select a from ids)) = array['agent_email','push_1'],
  'test lead: push at once at any hour (acceptance test)');
select t.ok(t.due('2026-12-23 20:01 America/New_York', (select b from ids)) = '{}',
  'outside the 24-hour window nothing is due');
select t.ok((select count(*) = 0 from lp.router_due(now()) r join lp.leads l on l.id = (r->>'lead_id')::uuid
             where l.intake_path = 'legacy_backfill'), 'legacy backfilled contacts never reach the router');
select t.ok((select r->'lead'->>'zip' = '07020' and r->'lead'->'channels' = '["call","email"]'
               and (r->'lead'->>'staffed_now')::boolean = false
               and (r->'lead'->>'callback_at')::timestamptz = '2026-12-22 09:00 America/New_York'
             from lp.router_due('2026-12-21 20:00:30 America/New_York', (select b from ids)) r limit 1),
  'due row carries channels and the next callback time');

-- ── claims: exactly once; record keeps the check made before the send ────
-- From here on the fixtures are "just arrived" (claims run on the real clock).
update lp.leads set created_at = now() - interval '1 minute' where id in ((select a from ids), (select b from ids));
set role service_role;
create temp table c1 as select lp.router_claim('push_1', (select a from ids)) as r;
create temp table c2 as select lp.router_claim('push_1', (select a from ids)) as r;
select lp.router_record('push_1', (select a from ids), 'sent', 'ntfy', 'ntfy-msg-1');
create temp table c3 as select lp.router_claim('push_1', (select a from ids)) as r;
reset role;
select t.ok((select (r->>'claimed')::boolean and (r->>'allowed')::boolean and r->'gate'->>'reason' = 'internal' from c1),
  'first claim wins; push_internal needs no lead consent');
select t.ok((select not (r->>'claimed')::boolean and r->>'reason' = 'in_flight' from c2), 'second claim while in flight refused');
select t.ok((select not (r->>'claimed')::boolean and r->>'reason' = 'done' from c3), 'after the record: done');
select t.ok((select count(*) = 1 and bool_and(outcome = 'sent' and provider = 'ntfy' and channel = 'push_internal'
               and purpose = 'agent_alert' and (consent_check_result->>'allowed')::boolean)
             from lp.contact_events where idempotency_key = 'agent_alert:push:' || (select a from ids) || ':1'),
  'step 6 (DB half): push recorded once with its consent check');
select t.ok(not ('push_1' = any(t.due(now(), (select a from ids)))), 'push_1 no longer due');
select t.ok(not ('push_2' = any(t.due(now() + interval '1 minute', (select a from ids)))), 'repeat push not before 3 min');
select t.ok('push_2' = any(t.due(now() + interval '4 minutes', (select a from ids))),
  'A lead, no call attempt after 3 min → repeat push');
select t.ok(not ('push_2' = any(t.due(now() + interval '4 minutes', (select b from ids)))), 'B lead: no repeat push');
set role service_role;
select t.fails($$select lp.router_record('agent_email', (select b from ids), 'sent', 'resend')$$, '%no router claim%',
  'cannot record a send that was never claimed');
select t.fails($$select lp.router_record('push_1', (select a from ids), 'blocked', 'ntfy')$$, '%sent or failed%',
  'router records only sent/failed');
reset role;

-- ── auto-reply gate ──────────────────────────────────────────────────────
select t.ok(not ('auto_ack' = any(t.due(now(), (select a from ids), repeat('a', 64)))), 'auto-reply off until approved');
set role authenticated;
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal2"}';
select lp.approve_auto_ack('ack-en-v1', repeat('a', 64));
reset request.jwt.claims;
reset role;
select t.ok((select value->>'approved_by' = 'Erekle Niniashvili' and (value->>'enabled')::boolean
             from lp.app_config where key = 'auto_ack')
        and exists (select 1 from lp.audit_log where action = 'auto_ack_approved'), 'approval stored and audited');
select t.ok(not ('auto_ack' = any(t.due(now(), (select a from ids), repeat('b', 64)))),
  'template changed in code (other sha256) → not sent');
select t.ok('auto_ack' = any(t.due(now(), (select a from ids), repeat('a', 64)))
        and 'auto_ack' = any(t.due(now(), (select b from ids), repeat('a', 64))), 'approved sha256 → auto-reply due');
select t.ok(not ('auto_ack' = any(t.due(now(), (select id from lp.leads where intake_key = 'k-dup'), repeat('a', 64)))),
  'duplicate submission → no second auto-reply');

-- step 9 (email): stop emails for B → the claim is refused and recorded as blocked
set role authenticated;
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal2"}';
select lp.agent_suppress((select b from ids), 'email', 'unsubscribe');
reset request.jwt.claims;
reset role;
set role service_role;
create temp table c4 as select lp.router_claim('auto_ack', (select b from ids)) as r;
select t.fails($$select lp.router_record('auto_ack', (select b from ids), 'sent', 'resend')$$, '%not allowed%',
  'a refused claim can never be recorded as sent');
reset role;
select t.ok((select (r->>'claimed')::boolean and not (r->>'allowed')::boolean and r->'gate'->>'reason' = 'suppressed' from c4),
  'step 9: suppressed email → claim refused');
select t.ok((select outcome = 'blocked' and template_id = 'ack-en-v1' and consent_check_result->>'reason' = 'suppressed'
             from lp.contact_events where idempotency_key = 'auto_ack:email:' || (select b from ids)),
  'blocked auto-reply recorded with the reason');
select t.ok((select email_hash = encode(extensions.digest('b.person@example.com', 'sha256'), 'hex') and channel = 'email'
             from lp.suppression_list where source_ref = 'agent:lead:' || (select b from ids)),
  'suppression stored as hashes only');

-- at most once: a claim that never reports back is recorded as failed, not resent
set role service_role;
create temp table c5 as select lp.router_claim('auto_ack', (select a from ids)) as r;
create temp table x1 as select lp.router_expire_claims(now() + interval '5 minutes') as n;
create temp table x2 as select lp.router_expire_claims(now() + interval '11 minutes') as n;
create temp table c6 as select lp.router_claim('auto_ack', (select a from ids)) as r;
reset role;
select t.ok((select (r->>'allowed')::boolean and r->'gate'->>'reason' = 'ok_test' from c5), 'test lead auto-reply claim allowed');
select t.ok((select n = 0 from x1) and (select n = 1 from x2), 'stale auto-reply claim expires after 10 min, once');
select t.ok((select outcome = 'failed' and (consent_check_result->>'expired_claim')::boolean
             from lp.contact_events where idempotency_key = 'auto_ack:email:' || (select a from ids)), 'expired claim recorded as failed');
select t.ok((select not (r->>'claimed')::boolean from c6), 'expired auto-reply is never resent');

set role authenticated;
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal2"}';
select lp.disable_auto_ack();
reset request.jwt.claims;
reset role;
select t.ok(not (select (value->>'enabled')::boolean from lp.app_config where key = 'auto_ack')
        and exists (select 1 from lp.audit_log where action = 'auto_ack_disabled'), 'auto-reply can be turned off, audited');

-- ── step 8: quiet hours ──────────────────────────────────────────────────
select t.ok(lp.can_contact((select b from ids), 'call', 'first_attempt', '2026-12-22 22:00 America/New_York')->>'reason' = 'quiet_hours',
  'step 8: can_contact at 22:00 ET → quiet_hours');
select t.ok(lp.can_contact((select b from ids), 'call', 'first_attempt', '2026-12-22 07:59 America/New_York')->>'reason' = 'quiet_hours',
  'quiet hours before 08:00 too');
select t.ok(lp.can_contact((select b from ids), 'call', 'first_attempt', '2026-12-22 10:00 America/New_York')->>'reason' = 'ok',
  'call at 10:00 ET allowed (only email was stopped)');
select t.ok(lp.can_contact((select b from ids), 'email', 'auto_ack', '2026-12-22 22:00 America/New_York')->>'reason' = 'suppressed',
  'email gate: suppressed (quiet hours apply to call/text only)');

-- ── step 7: Call tap (quiet hours opened for the run, then restored) ─────
update lp.app_config set value = '{"start":"00:00","end":"24:00","tz_rule":"recipient_local","state_overrides":{}}' where key = 'quiet_hours';
set role authenticated;
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal2"}';
create temp table k1 as select lp.agent_call_attempt((select b from ids), '00000000-0000-4000-8000-000000000001') as r;
create temp table k1b as select lp.agent_call_attempt((select b from ids), '00000000-0000-4000-8000-000000000001') as r;
create temp table k2 as select lp.agent_call_attempt((select b from ids), '00000000-0000-4000-8000-000000000002') as r;
create temp table q1 as select array_agg(r) as rows from lp.agent_queue() r;
create temp table l1 as select lp.agent_lead((select b from ids)) as r;
select t.fails($$select lp.agent_call_attempt((select a from ids), '00000000-0000-4000-8000-000000000001')$$,
  '%another lead%', 'a tap key cannot be reused for another lead');
select t.fails($$select lp.agent_call_attempt((select a from ids), 'not-a-uuid')$$, '%UUID%', 'tap key must be a UUID');
reset request.jwt.claims;
reset role;
select t.ok((select (r->>'allowed')::boolean and r->>'phone' = '+12015552345' and r->>'purpose' = 'first_attempt' from k1),
  'step 7: tap → allowed, phone returned');
select t.ok((select count(*) = 1 and bool_and((consent_check_result->>'allowed')::boolean and channel = 'call'
               and purpose = 'first_attempt' and provider = 'agent_phone' and outcome is null)
             from lp.contact_events where idempotency_key = 'call:00000000-0000-4000-8000-000000000001'),
  'step 7: contact_events row written with consent_check_result.allowed = true');
select t.ok((select (r->>'replayed')::boolean and (r->>'allowed')::boolean from k1b), 'double tap → same row, no second attempt');
select t.ok((select r->>'purpose' = 'retry' from k2), 'second tap is a retry');
select t.ok((select status = 'contacting' from lp.leads where id = (select b from ids)), 'lead moves to contacting');
select t.ok((select r->'call'->>'purpose' = 'retry' and jsonb_array_length(r->'touches') >= 3
               and r->'lead'->>'phone' = '+12015552345' from l1), 'agent_lead shows touches and the call gate');
select t.ok((select bool_or(x->>'id' = (select a from ids)::text and (x->>'is_test')::boolean) from q1, unnest(rows) x),
  'queue lists the test lead, marked as a test');

-- blocked taps do not use up an attempt; step 9 (call)
set role authenticated;
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal2"}';
select lp.agent_suppress((select a from ids), 'all', 'verbal_request');
create temp table k3 as select lp.agent_call_attempt((select a from ids), '00000000-0000-4000-8000-000000000003') as r;
create temp table k4 as select lp.agent_call_attempt((select b from ids), '00000000-0000-4000-8000-000000000004') as r;
create temp table k5 as select lp.agent_call_attempt((select b from ids), '00000000-0000-4000-8000-000000000005') as r;
reset request.jwt.claims;
reset role;
select t.ok(lp.can_contact((select a from ids), 'call', 'first_attempt')->>'reason' = 'suppressed',
  'step 9: insert suppression → can_contact returns suppressed');
select t.ok((select not (r->>'allowed')::boolean and r->>'reason' = 'suppressed' and r->>'phone' is null from k3),
  'blocked tap: no phone number handed out');
select t.ok((select outcome = 'blocked' from lp.contact_events where idempotency_key = 'call:00000000-0000-4000-8000-000000000003'),
  'blocked tap recorded');
select t.ok(lp.agent_call_purpose((select a from ids)) = 'first_attempt', 'a blocked tap is not an attempt');
select t.ok((select (r->>'allowed')::boolean from k4) and (select not (r->>'allowed')::boolean and r->>'reason' = 'max_attempts' from k5),
  'third attempt allowed, fourth refused (max_call_attempts = 3)');
select t.ok(exists (select 1 from lp.audit_log where action = 'suppress' and entity_id = (select a from ids)::text),
  'stop request audited');
update lp.app_config set value = '{"start":"08:00","end":"21:00","tz_rule":"recipient_local","state_overrides":{}}' where key = 'quiet_hours';

-- ── append-only still holds for the new writers ──────────────────────────
select t.fails($$update lp.contact_events set outcome = 'sent' where idempotency_key = 'call:00000000-0000-4000-8000-000000000003'$$,
  '%append-only%', 'contact_events stays append-only');

-- ── no lp function is open beyond the explicit list ──────────────────────
select t.ok((select coalesce(string_agg(p.oid::regprocedure::text || ' → ' || r.rolname, ', '), '') = ''
             from pg_proc p join pg_namespace n on n.oid = p.pronamespace
             cross join (values ('public'), ('anon'), ('authenticated'), ('service_role')) as r0(rolname)
             left join pg_roles r on r.rolname = r0.rolname
             where n.nspname = 'lp'
               and (case when r0.rolname = 'public'
                         then exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                                      where a.grantee = 0 and a.privilege_type = 'EXECUTE')
                         else has_function_privilege(r.oid, p.oid, 'EXECUTE') end)
               and not (r0.rolname = 'authenticated' and p.proname in
                         ('is_admin','approve_consent_text','agent_lead','agent_call_attempt','agent_queue',
                          'agent_suppress','agent_auto_ack_status','approve_auto_ack','disable_auto_ack',
                          'agent_log_call','agent_log_soa','agent_log_enrollment','agent_lead_records',
                          'agent_measurement','agent_offline_mark_uploaded','agent_outbox_replay',
                          'agent_save_asset','agent_approve_asset','agent_set_asset_status','agent_assets',
                          'agent_offline_status','agent_set_offline_mode',
                          'agent_meta_status','agent_meta_record_check','agent_set_meta_capi'))
               and not (r0.rolname = 'service_role' and p.proname in
                         ('intake_lead','log_agent_alert','sync_tpmo_config','tpmo_disclaimer_en',
                          'router_due','router_claim','router_record','router_expire_claims',
                          'outbox_claim','outbox_result','outbox_dead_alerts','evaluate_rules',
                          'report_claim','job_claim','job_record',
                          'acceptance_begin','acceptance_check','acceptance_quiet_hours','acceptance_suppress',
                          'acceptance_append_only_probe','acceptance_finish','offline_mode','meta_capi_on'))),
  'every lp function is closed except the explicit API list');

select t.ok(true, 'ALL LP ROUTER TESTS PASSED');
