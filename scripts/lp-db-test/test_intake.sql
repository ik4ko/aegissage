-- Lead pipeline PR-04 assertions: lp.intake_lead(). Runs after test.sql in
-- the same database (consent text v1 is approved there; t.ok/t.fails exist).
\set QUIET on
set client_min_messages = notice;

grant usage on schema t to service_role;
create function t.payload(k text, over jsonb default '{}') returns jsonb language sql security definer as $$
  select jsonb_build_object(
    'intake_key', k, 'intake_path', 'web', 'full_name', 'Pat Example',
    'phone', '+12015550142', 'email', 'pat@example.com', 'zip', '07020',
    'part_ab', 'yes', 'turning_65', false, 'need_category', 'plan_ending', 'language_pref', 'en',
    'source_channel', 'facebook', 'lead_grade', 'A', 'paid', true, 'is_test', true, 'fraud_flags', '[]'::jsonb,
    'consent', jsonb_build_object('channels', '["call","email"]'::jsonb, 'text_version_id', 'lp-consent-en-2026-12-v1',
       'rendered_sha256', (select sha256 from lp.consent_text_versions where id = 'lp-consent-en-2026-12-v1'),
       'source', 'web_form', 'ip', '198.51.100.7', 'user_agent', 'UA', 'page_url', 'https://www.aegissage.com/x',
       'checkbox_default_unchecked', true),
    'attribution', '{"utm_source":"facebook","utm_campaign":"plan-ending","utm_content":"A03-H2","fbclid":"fb1"}'::jsonb
  ) || over;
$$;

-- ── privileges ───────────────────────────────────────────────────────────
set role anon;
select t.fails($$select lp.intake_lead('{}')$$, '%permission denied%', 'anon cannot call intake_lead');
reset role;
set role authenticated;
select t.fails($$select lp.intake_lead('{}')$$, '%permission denied%', 'authenticated cannot call intake_lead');
reset role;

-- ── pepper missing → refused (route spools) ──────────────────────────────
delete from vault.decrypted_secrets;
select t.fails($$select lp.intake_lead(t.payload('k-nopepper'))$$, '%phone_pepper is missing%',
  'no pepper: intake refuses rather than store an unhashed phone');
insert into vault.decrypted_secrets values ('phone_pepper', 'test-pepper');

set role service_role;
-- ── steps 1, 2, 5 ────────────────────────────────────────────────────────
create temp table r1 as select lp.intake_lead(t.payload('k-1')) as r;
reset role;
select t.ok((select (r->>'replayed')::boolean = false and (r->>'qualified')::boolean and r->>'state' = 'NJ' from r1),
  'step 1: test lead accepted, NJ, qualified');
select t.ok((select count(*) = 1 from lp.consent_records c join lp.leads l on l.id = c.lead_id
             where l.intake_key = 'k-1' and c.kind = 'grant' and c.channels = array['call','email']
               and c.rendered_text_sha256 = (select sha256 from lp.consent_text_versions where id = c.consent_text_version_id)
               and c.ip_address = '198.51.100.7' and c.user_agent = 'UA' and c.page_url is not null
               and c.checkbox_default_unchecked),
  'step 2: one consent row, approved hash, ip/ua/url present, only ticked channels');
select t.ok((select lead_grade = 'A' and phone_hash = lp.hash_phone('+12015550142') and is_test
             and intake_path = 'web' and geo_in_scope and fraud_score = 0 from lp.leads where intake_key = 'k-1'),
  'step 5: grade stored, phone hashed, test flag, in scope');
select t.ok((select count(*) = 2 from lp.events e join lp.leads l on l.id = e.lead_id
             where l.intake_key = 'k-1' and e.name in ('lead_submitted','lead_qualified') and e.is_test),
  'step 5: lead_submitted + lead_qualified events');
select t.ok((select not (props ?| array['zip','phone','email','full_name','part_ab','need_category','ip'])
               and props->>'zip3' = '070' and props->>'utm_content' = 'A03-H2'
             from lp.events where idempotency_key = 'ls:k-1'),
  'event props carry only the allow-list (zip3, no PII, no need/part_ab)');
select t.ok((select fbclid = 'fb1' and is_first_touch and landing_url = 'https://www.aegissage.com/x'
             from lp.attribution_touches a join lp.leads l on l.id = a.lead_id where l.intake_key = 'k-1'),
  'attribution touch stored');

-- ── idempotency (same key = same lead, spool replay too) ─────────────────
set role service_role;
create temp table r2 as select lp.intake_lead(t.payload('k-1')) as r;
create temp table r3 as select lp.intake_lead(t.payload('k-1', '{"intake_path":"spool_replay","captured_at":"2026-12-22T15:00:00Z"}')) as r;
reset role;
select t.ok((select (r2.r->>'replayed')::boolean and (r3.r->>'replayed')::boolean
               and r2.r->>'lead_id' = r1.r->>'lead_id' and r3.r->>'lead_id' = r1.r->>'lead_id' from r1, r2, r3),
  'same intake_key twice (and as a spool replay): same lead, replayed=true');
select t.ok((select count(*) = 1 from lp.leads where intake_key = 'k-1')
        and (select count(*) = 1 from lp.consent_records where idempotency_key = 'consent:k-1')
        and (select count(*) = 2 from lp.events where idempotency_key in ('ls:k-1', 'lq:' || (select id from lp.leads where intake_key = 'k-1'))),
  'replay idempotent: still 1 lead, 1 consent row, 2 events');

-- ── spool replay of a new key keeps the original capture time ────────────
set role service_role;
select lp.intake_lead(t.payload('k-spool', '{"intake_path":"spool_replay","captured_at":"2026-12-22T15:00:00Z","phone":"+12015550143"}'));
reset role;
select t.ok((select intake_path = 'spool_replay' and created_at = '2026-12-22T15:00:00Z'
               and (select captured_at from lp.consent_records where idempotency_key = 'consent:k-spool') = '2026-12-22T15:00:00Z'
             from lp.leads where intake_key = 'k-spool'),
  'spool replay: lead + consent keep the original submission time');
set role service_role;
select lp.intake_lead(t.payload('k-webtime', '{"captured_at":"2020-01-01T00:00:00Z","phone":"+12015550144"}'));
reset role;
select t.ok((select created_at > now() - interval '1 minute' from lp.leads where intake_key = 'k-webtime'),
  'a live web submission cannot backdate itself');

-- ── dedupe: same phone + ZIP within 30 days ──────────────────────────────
set role service_role;
create temp table r4 as select lp.intake_lead(t.payload('k-dup')) as r;
reset role;
select t.ok((select r->>'duplicate_of' = (select id::text from lp.leads where intake_key = 'k-1')
               and not (r->>'qualified')::boolean from r4),
  'same phone + ZIP within 30 days → is_duplicate_of, not qualified');
set role service_role;
select lp.intake_lead(t.payload('k-otherzip', '{"zip":"07024"}'));
reset role;
select t.ok((select is_duplicate_of is null from lp.leads where intake_key = 'k-otherzip'), 'same phone, other ZIP → not a duplicate');

-- ── geo ──────────────────────────────────────────────────────────────────
set role service_role;
select lp.intake_lead(t.payload('k-pa-paid', '{"zip":"19103","phone":"+12155550145"}'));
select lp.intake_lead(t.payload('k-pa-org',  '{"zip":"19103","phone":"+12155550146","paid":false}'));
select lp.intake_lead(t.payload('k-ca',      '{"zip":"90210","phone":"+13105550147","paid":false}'));
reset role;
select t.ok((select not geo_in_scope and state = 'PA' from lp.leads where intake_key = 'k-pa-paid'), 'paid traffic from PA → out of paid scope');
select t.ok((select geo_in_scope from lp.leads where intake_key = 'k-pa-org'), 'organic PA → in scope');
select t.ok((select not geo_in_scope and state = 'OTHER' from lp.leads where intake_key = 'k-ca')
        and not exists (select 1 from lp.events e join lp.leads l on l.id = e.lead_id where l.intake_key = 'k-ca' and e.name = 'lead_qualified'),
  'out-of-area ZIP → OTHER, stored, not qualified');

-- ── qualification needs Part A + B = yes ─────────────────────────────────
set role service_role;
select lp.intake_lead(t.payload('k-notsure', '{"part_ab":"not_sure","phone":"+12015550148"}'));
reset role;
select t.ok(not exists (select 1 from lp.events e join lp.leads l on l.id = e.lead_id where l.intake_key = 'k-notsure' and e.name = 'lead_qualified'),
  'part_ab not_sure → lead_submitted only');

-- ── fraud: app flags + velocity ──────────────────────────────────────────
set role service_role;
select lp.intake_lead(t.payload('k-fast', '{"fraud_flags":["too_fast","ip_state_mismatch","made_up"],"phone":"+12015550149"}'));
reset role;
select t.ok((select fraud_score = 55 and fraud_flags @> array['too_fast','ip_state_mismatch'] and not ('made_up' = any(fraud_flags))
             from lp.leads where intake_key = 'k-fast')
        and not exists (select 1 from lp.events where idempotency_key = 'lq:' || (select id from lp.leads where intake_key = 'k-fast')),
  'fraud: weights summed (40+15), unknown flags ignored, ≥50 not qualified');

-- velocity uses real (non-test) leads: 3 from one /24 in 10 minutes, the 4th is flagged
set role service_role;
select lp.intake_lead(t.payload('k-v' || i, jsonb_build_object('is_test', false, 'phone', '+1201777000' || i,
         'consent', t.payload('x')->'consent' || jsonb_build_object('ip', '203.0.113.' || (10 + i)))))
  from generate_series(1, 4) i;
reset role;
select t.ok((select not ('velocity' = any(fraud_flags)) from lp.leads where intake_key = 'k-v3')
        and (select 'velocity' = any(fraud_flags) and fraud_score >= 50 and not is_test from lp.leads where intake_key = 'k-v4'),
  'velocity: 4th submission from the same /24 within 10 minutes is flagged');

-- ── input rules enforced in the database too ─────────────────────────────
set role service_role;
select t.fails($$select lp.intake_lead(t.payload('k-noch', '{"consent":{"channels":[]}}'))$$, '%no consent channel%', 'no channel ticked → refused');
select t.fails($$select lp.intake_lead(t.payload('k-mail', jsonb_build_object('consent', t.payload('x')->'consent' || '{"channels":["call"]}')))$$,
  '%email given without email consent%', 'K-06: email without the email box → refused');
select t.fails($$select lp.intake_lead(t.payload('k-real', '{"phone":"+12015551234","is_test":true}'))$$,
  '%fictional%', 'is_test with a real-looking number → refused');
select t.fails($$select lp.intake_lead(t.payload('k-need', '{"need_category":"diabetes","phone":"+12015550150"}'))$$,
  '%need_category%', 'need_category outside the fixed list → refused');
select t.fails($$select lp.intake_lead(t.payload('k-hash', jsonb_build_object('consent', t.payload('x')->'consent' || jsonb_build_object('rendered_sha256', repeat('0',64)))))$$,
  '%hash mismatch%', 'rendered hash ≠ approved text → refused (G2)');
reset role;
select t.ok((select count(*) = 0 from lp.leads where intake_key in ('k-noch','k-mail','k-real','k-need','k-hash')),
  'refused submissions leave no partial rows (one transaction)');

-- ── agent alert log + step 12 ────────────────────────────────────────────
select id as k1 from lp.leads where intake_key = 'k-1' \gset
set role service_role;
select lp.log_agent_alert(:'k1', 'resend', 'sent', 'msg_1');
select lp.log_agent_alert(:'k1', 'resend', 'sent', 'msg_1');
-- the server role reaches lp only through these functions, never the tables
select t.fails($$select count(*) from lp.leads$$, '%permission denied%', 'service role has no direct table access');
reset role;

-- ── missing IP is flagged, and still recorded honestly ──────────────────
set role service_role;
select lp.intake_lead(t.payload('k-noip', jsonb_build_object('phone', '+12015550151',
         'consent', t.payload('x')->'consent' || '{"ip":null}')));
reset role;
select t.ok((select 'no_ip' = any(fraud_flags) and fraud_score = 20 from lp.leads where intake_key = 'k-noip'),
  'no IP → no_ip flag (20)');
select t.ok((select count(*) = 1 and bool_and((consent_check_result->>'allowed')::boolean) from lp.contact_events
             where purpose = 'agent_alert' and lead_id = (select id from lp.leads where intake_key = 'k-1')),
  'agent alert logged once with its can_contact() result');
select t.fails($$update lp.consent_records set channels = array['text'] where idempotency_key = 'consent:k-1'$$,
  '%append-only%', 'step 12: consent rows cannot be edited');

select t.ok(true, 'ALL LP INTAKE TESTS PASSED');
