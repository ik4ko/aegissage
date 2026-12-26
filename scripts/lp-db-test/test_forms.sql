-- Lead pipeline PR-07 assertions: agent quick forms (calls, SOA,
-- applications), the qualified_call trigger and the other events past the
-- form. Runs after test.sql, test_intake.sql, test_tpmo.sql, test_router.sql.
\set QUIET on
set client_min_messages = notice;

-- ── fixtures: two test leads ─────────────────────────────────────────────
set role service_role;
select lp.intake_lead(t.payload('k-f-1', '{"phone":"+12015550171","email":"test-f1@aegissage.com"}'));
select lp.intake_lead(t.payload('k-f-2', '{"phone":"+12015550172","email":"test-f2@aegissage.com","zip":"07024"}'));
reset role;
create temp table f as select
  (select id from lp.leads where intake_key = 'k-f-1') as a,
  (select id from lp.leads where intake_key = 'k-f-2') as b;
grant select on f to authenticated, service_role;

-- JSON for a call from lead a, with overrides.
create function t.call(k text, over jsonb default '{}') returns jsonb language sql security definer as $$
  select jsonb_build_object('key', k, 'lead', (select a from f), 'line', 'public', 'direction', 'outbound',
    'started_at', now() - interval '30 minutes', 'duration_seconds', 95, 'connected_human', true,
    'caller_confirmed_ab', true, 'zip_in_scope', true, 'call_class', 'triage') || over;
$$;
grant execute on function t.call(text, jsonb) to authenticated;

-- ── privileges ───────────────────────────────────────────────────────────
set role authenticated;
set request.jwt.claims = '{"sub":"22222222-2222-2222-2222-222222222222","aal":"aal2"}';
select t.fails($$select lp.agent_log_call(t.call('00000000-0000-4000-8000-0000000000f0'))$$, '%not an admin%',
  'non-agent cannot log a call');
select t.fails($$select lp.agent_log_soa('{}')$$, '%not an admin%', 'non-agent cannot record an SOA');
select t.fails($$select lp.agent_log_enrollment('{}')$$, '%not an admin%', 'non-agent cannot record an application');
select t.fails($$select lp.agent_lead_records((select a from f))$$, '%not an admin%', 'non-agent cannot read records');
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal1"}';
select t.fails($$select lp.agent_log_call(t.call('00000000-0000-4000-8000-0000000000f0'))$$, '%not an admin%',
  'agent without the TOTP step: refused');
reset request.jwt.claims;
reset role;
set role service_role;
select t.fails($$select lp.agent_log_call('{}')$$, '%permission denied%', 'service role cannot fake an agent call log');
reset role;

-- From here on: the agent, TOTP-verified.
set role authenticated;
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal2"}';

-- ── public-line triage call → call_connected + qualified_call ────────────
create temp table c1 as select lp.agent_log_call(t.call('00000000-0000-4000-8000-0000000000f1')) as r;
create temp table c1b as select lp.agent_log_call(t.call('00000000-0000-4000-8000-0000000000f1')) as r;
select t.fails($$select lp.agent_log_call(t.call('00000000-0000-4000-8000-0000000000f2', '{"call_class":"marketing_sales"}'))$$,
  '%public_is_triage%', 'public line: plan talk refused (C-07, triage only)');
select t.fails($$select lp.agent_log_call(t.call('00000000-0000-4000-8000-0000000000f2', '{"disclaimer_stated_at_seconds":20}'))$$,
  '%public_is_triage%', 'public line: no disclaimer/SOA fields');
select t.fails($$select lp.agent_log_call(t.call('00000000-0000-4000-8000-0000000000f2', '{"notes":"x"}'))$$,
  '%extra_field%', 'an extra field (e.g. notes) is refused (C-06)');
select t.fails($$select lp.agent_log_call(t.call('00000000-0000-4000-8000-0000000000f2', '{"started_at":"2999-01-01T00:00:00Z"}'))$$,
  '%future_time%', 'a call in the future is refused');
select t.fails($$select lp.agent_log_call(t.call('00000000-0000-4000-8000-0000000000f2') - 'duration_seconds')$$,
  '%bad_duration%', 'call length is required');
select t.fails($$select lp.agent_log_call(t.call('00000000-0000-4000-8000-0000000000f2') - 'connected_human')$$,
  '%bad_connected%', 'talked yes/no is required');
select t.fails($$select lp.agent_log_call(t.call('not-a-key'))$$, '%bad_key%', 'form key must be a UUID');
reset request.jwt.claims;
reset role;

select t.ok((select (r->'events') = '["call_connected","qualified_call"]'::jsonb and not (r->>'replayed')::boolean from c1),
  'QC: connected ≥ 60 s + Parts A and B confirmed + ZIP in scope → qualified_call fires');
select t.ok((select (r->>'replayed')::boolean and r->>'call_id' = (select r->>'call_id' from c1) from c1b),
  'same form key again → same call, nothing new');
select t.ok((select count(*) = 1 from lp.events where name = 'qualified_call' and lead_id = (select a from f)),
  'one qualified_call event');
select t.ok((select is_test and props = jsonb_build_object('line','public','source_channel','facebook')
                and idempotency_key = 'qc:' || (select r->>'call_id' from c1)
             from lp.events where name = 'qualified_call' and lead_id = (select a from f)),
  'qualified_call: key qc:{call_id}, allow-listed props only, marked test');
select t.ok((select props = '{"line":"public","direction":"outbound","duration_bucket":"60-299"}'::jsonb
             from lp.events where name = 'call_connected' and lead_id = (select a from f)),
  'call_connected: line, direction, duration bucket only');
select t.ok((select status = 'qualified' from lp.leads where id = (select a from f)), 'lead → qualified');
select t.ok((select retention_until = ((now() - interval '30 minutes') + interval '6 years')::date and recording_location = 'none'
             from lp.calls where id = (select (r->>'call_id')::uuid from c1)),
  'public-line call kept 6 years, no recording');

-- ── calls that do not qualify ────────────────────────────────────────────
set role authenticated;
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal2"}';
create temp table c2 as select lp.agent_log_call(t.call('00000000-0000-4000-8000-0000000000f3',
  jsonb_build_object('lead', (select b from f), 'duration_seconds', 45))) as r;
create temp table c3 as select lp.agent_log_call(t.call('00000000-0000-4000-8000-0000000000f4',
  jsonb_build_object('lead', (select b from f), 'duration_seconds', 0, 'connected_human', false))) as r;
create temp table c4 as select lp.agent_log_call(t.call('00000000-0000-4000-8000-0000000000f5',
  jsonb_build_object('lead', (select b from f), 'caller_confirmed_ab', null))) as r;
reset request.jwt.claims;
reset role;
select t.ok((select r->'events' = '["call_connected"]'::jsonb from c2), 'under 60 s: connected, not qualified');
select t.ok((select r->'events' = '[]'::jsonb from c3), 'no answer: no events');
select t.ok((select r->'events' = '["call_connected"]'::jsonb from c4), 'Parts A and B not asked: not qualified');
select t.ok((select count(*) = 0 from lp.events where name = 'qualified_call' and lead_id = (select b from f)),
  'lead b has no qualified_call');
select t.ok((select status = 'contacted' from lp.leads where id = (select b from f)), 'lead b → contacted');

-- ── corrections: no double counting ──────────────────────────────────────
set role authenticated;
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal2"}';
create temp table c5 as select lp.agent_log_call(t.call('00000000-0000-4000-8000-0000000000f6',
  jsonb_build_object('corrects_id', (select r->>'call_id' from c1), 'duration_seconds', 130))) as r;
select t.fails($$select lp.agent_log_call(t.call('00000000-0000-4000-8000-0000000000f7',
  jsonb_build_object('corrects_id', (select r->>'call_id' from c1))))$$, '%already corrected%',
  'correct only the newest version');
select t.fails($$select lp.agent_log_call(t.call('00000000-0000-4000-8000-0000000000f7',
  jsonb_build_object('corrects_id', (select r->>'call_id' from c2))))$$, '%not this person%',
  'cannot correct another person''s call');
create temp table rec1 as select lp.agent_lead_records((select a from f)) as r;
reset request.jwt.claims;
reset role;
select t.ok((select count(*) = 1 from lp.events where name = 'qualified_call' and lead_id = (select a from f))
            and (select r->'events' = '["call_connected","qualified_call"]'::jsonb from c5),
  'a correction of a qualified call does not count a second qualified_call');
select t.ok((select jsonb_array_length(r->'calls') = 1 and r->'calls'->0->>'id' = (select r->>'call_id' from c5) from rec1),
  'the lead page shows the corrected call only');

-- ── sales line: SOA, disclaimer, recording ───────────────────────────────
select t.fails($$insert into lp.calls(lead_id, line, direction, started_at, duration_seconds, connected_human, call_class,
    disclaimer_stated_at_seconds, recording_location, retention_until, entered_by, idempotency_key)
  values ((select a from f), 'sales', 'outbound', now(), 600, true, 'marketing_sales', 20, 'sunfire', current_date, 'agent_form', 'raw-1')$$,
  '%sales_needs_soa%', 'ACCEPTANCE: a sales call without an SOA is rejected by the table itself (C-08)');

set role authenticated;
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal2"}';
select t.fails($$select lp.agent_log_call(t.call('00000000-0000-4000-8000-0000000000f8',
  '{"line":"sales","call_class":"marketing_sales","disclaimer_stated_at_seconds":20}'))$$,
  '%sales_needs_soa%', 'ACCEPTANCE: the form refuses a sales call without an SOA, with a plain reason');
select t.fails($$select lp.agent_log_soa(jsonb_build_object('key','00000000-0000-4000-8000-0000000000e1','lead',(select a from f),
  'method','verbal_recorded','products_scope','["MAPD","XYZ"]'::jsonb,'captured_at',now(),'storage_location','sunfire'))$$,
  '%bad_scope%', 'SOA: unknown plan type refused');
select t.fails($$select lp.agent_log_soa(jsonb_build_object('key','00000000-0000-4000-8000-0000000000e1','lead',(select a from f),
  'method','verbal_recorded','products_scope','["MAPD"]'::jsonb,'captured_at',now(),'storage_location','sunfire',
  'sunfire_ref','has diabetes'))$$, '%bad_ref%', 'SOA: reference cannot hold a sentence');
create temp table s1 as select lp.agent_log_soa(jsonb_build_object('key','00000000-0000-4000-8000-0000000000e1',
  'lead',(select a from f),'method','verbal_recorded','products_scope','["MAPD","PDP"]'::jsonb,
  'captured_at', now() - interval '20 minutes','storage_location','sunfire','sunfire_ref','SF-123')) as r;
create temp table s1b as select lp.agent_log_soa(jsonb_build_object('key','00000000-0000-4000-8000-0000000000e1',
  'lead',(select a from f),'method','verbal_recorded','products_scope','["MAPD","PDP"]'::jsonb,
  'captured_at', now() - interval '20 minutes','storage_location','sunfire','sunfire_ref','SF-123')) as r;
-- SOA for lead b, to test "someone else's SOA".
create temp table s2 as select lp.agent_log_soa(jsonb_build_object('key','00000000-0000-4000-8000-0000000000e2',
  'lead',(select b from f),'method','electronic','products_scope','["PDP"]'::jsonb,
  'captured_at', now() - interval '2 hours','storage_location','fmo_portal')) as r;

-- same-day sales call 10 minutes after the SOA (no 48-hour wait, K-05)
create temp table c6 as select lp.agent_log_call(t.call('00000000-0000-4000-8000-0000000000f9',
  jsonb_build_object('line','sales','call_class','marketing_sales','started_at', now() - interval '10 minutes',
    'duration_seconds', 900, 'soa_id', (select r->>'soa_id' from s1), 'disclaimer_stated_at_seconds', 25,
    'benefits_discussed_at_seconds', 180, 'recording_ref', 'SF-REC-1'))) as r;
select t.fails($$select lp.agent_log_call(t.call('00000000-0000-4000-8000-0000000000fa',
  jsonb_build_object('line','sales','call_class','marketing_sales','soa_id',(select r->>'soa_id' from s1),
    'disclaimer_stated_at_seconds', 75)))$$, '%first 60 seconds%', 'disclaimer after 60 s refused (C-01)');
select t.fails($$select lp.agent_log_call(t.call('00000000-0000-4000-8000-0000000000fa',
  jsonb_build_object('line','sales','call_class','marketing_sales','soa_id',(select r->>'soa_id' from s1),
    'disclaimer_stated_at_seconds', 40, 'benefits_discussed_at_seconds', 30)))$$, '%before any plan benefits%',
  'disclaimer after benefits refused (C-01, K-02)');
select t.fails($$select lp.agent_log_call(t.call('00000000-0000-4000-8000-0000000000fa',
  jsonb_build_object('line','sales','call_class','marketing_sales','soa_id',(select r->>'soa_id' from s2),
    'disclaimer_stated_at_seconds', 20)))$$, '%not this person%', 'someone else''s SOA refused');
select t.fails($$select lp.agent_log_call(t.call('00000000-0000-4000-8000-0000000000fa',
  jsonb_build_object('line','sales','call_class','triage','soa_id',(select r->>'soa_id' from s1),
    'disclaimer_stated_at_seconds', 20)))$$, '%bad_class%', 'recorded line is a sales or enrollment call');
-- call started 1 hour ago, benefits at 2 minutes, SOA only 20 minutes ago → refused by the trigger
select t.fails($$select lp.agent_log_call(t.call('00000000-0000-4000-8000-0000000000fa',
  jsonb_build_object('line','sales','call_class','marketing_sales','started_at', now() - interval '1 hour',
    'duration_seconds', 900, 'soa_id', (select r->>'soa_id' from s1), 'disclaimer_stated_at_seconds', 20,
    'benefits_discussed_at_seconds', 120)))$$, '%soa_after_benefits%',
  'SOA recorded after plans were discussed: refused');
reset request.jwt.claims;
reset role;

select t.ok((select not (r->>'replayed')::boolean from s1) and (select (r->>'replayed')::boolean from s1b)
            and (select count(*) = 1 from lp.soa_records where lead_id = (select a from f)),
  'SOA: one row per form key');
select t.ok((select props = '{"method":"verbal_recorded"}'::jsonb and is_test
             from lp.events where idempotency_key = 'soa:' || (select r->>'soa_id' from s1)),
  'soa_signed event: method only (scope stays home)');
select t.ok((select retention_until = ((now() - interval '20 minutes') + interval '10 years')::date
             from lp.soa_records where id = (select (r->>'soa_id')::uuid from s1)), 'SOA kept 10 years');
select t.ok((select r->'events' = '["call_connected","qualified_call"]'::jsonb from c6), 'same-day sales call accepted');
select t.ok((select recording_location = 'sunfire' and retention_until = ((now() - interval '10 minutes') + interval '10 years')::date
             from lp.calls where id = (select (r->>'call_id')::uuid from c6)), 'sales call: Sunfire recording, kept 10 years');
select t.ok((select status = 'soa' from lp.leads where id = (select a from f)),
  'status only moves forward (soa stays soa after a later qualified call)');

-- ── applications / enrollments ───────────────────────────────────────────
set role authenticated;
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal2"}';
select t.fails($$select lp.agent_log_enrollment(jsonb_build_object('key','00000000-0000-4000-8000-0000000000d1',
  'lead',(select b from f),'carrier','Example Health','product_type','MAPD','status','submitted',
  'application_submitted_at', now()))$$, '%enrollment_needs_soa%',
  'MA application without an MA-scope SOA refused (lead b has only a Part D SOA)');
select t.fails($$select lp.agent_log_enrollment(jsonb_build_object('key','00000000-0000-4000-8000-0000000000d1',
  'lead',(select a from f),'carrier','Has COPD, wants cheap plan','product_type','MAPD','status','submitted',
  'application_submitted_at', now()))$$, '%bad_carrier%', 'carrier field cannot hold a sentence');
select t.fails($$select lp.agent_log_enrollment(jsonb_build_object('key','00000000-0000-4000-8000-0000000000d1',
  'lead',(select a from f),'carrier','Example Health','product_type','MAPD','status','submitted'))$$,
  '%submitted is required%', 'submitted needs a submission time');
create temp table e1 as select lp.agent_log_enrollment(jsonb_build_object('key','00000000-0000-4000-8000-0000000000d1',
  'lead',(select a from f),'carrier','Example Health','product_type','MAPD','status','submitted',
  'application_submitted_at', now() - interval '5 minutes','sunfire_app_ref','APP-1')) as r;
create temp table e2 as select lp.agent_log_enrollment(jsonb_build_object('key','00000000-0000-4000-8000-0000000000d2',
  'lead',(select a from f),'carrier','Example Health','product_type','MAPD','status','effective',
  'application_submitted_at', now() - interval '5 minutes','effective_date', current_date,
  'supersedes_id', (select r->>'enrollment_id' from e1))) as r;
select t.fails($$select lp.agent_log_enrollment(jsonb_build_object('key','00000000-0000-4000-8000-0000000000d3',
  'lead',(select a from f),'carrier','Example Health','product_type','MAPD','status','cancelled',
  'supersedes_id', (select r->>'enrollment_id' from e1)))$$, '%already updated%', 'update only the newest version');
create temp table e3 as select lp.agent_log_enrollment(jsonb_build_object('key','00000000-0000-4000-8000-0000000000d4',
  'lead',(select b from f),'carrier','Example Supplement Co','product_type','MEDIGAP','status','pending',
  'application_submitted_at', now() - interval '1 minute')) as r;
create temp table rec2 as select lp.agent_lead_records((select a from f)) as r;
reset request.jwt.claims;
reset role;

select t.ok((select r->'events' = '["application_submitted"]'::jsonb from e1),
  'application_submitted fires on a submitted application');
select t.ok((select r->'events' = '["application_submitted","enrollment_effective"]'::jsonb from e2)
            and (select count(*) = 1 from lp.events where name = 'application_submitted' and lead_id = (select a from f)),
  'effective update → enrollment_effective; still one application_submitted');
select t.ok((select props = '{"product_type_group":"MA_PD"}'::jsonb from lp.events
             where idempotency_key = 'ee:' || (select r->>'enrollment_id' from e1)),
  'enrollment events carry product group only (no carrier, no plan)');
select t.ok((select status = 'enrolled' and retention_class = 'enrolled' from lp.leads where id = (select a from f)),
  'lead → enrolled, 10-year class');
select t.ok((select r->'events' = '["application_submitted"]'::jsonb from e3)
            and (select props->>'product_type_group' = 'MEDIGAP' from lp.events
                 where idempotency_key = 'as:' || (select r->>'enrollment_id' from e3)),
  'Medigap application needs no SOA');
select t.ok((select jsonb_array_length(r->'enrollments') = 1 and r->'enrollments'->0->>'status' = 'effective'
                and jsonb_array_length(r->'soas') = 1 from rec2),
  'the lead page shows the newest application status');

-- ── events never carry PII ───────────────────────────────────────────────
select t.ok(not exists (select 1 from lp.events e, jsonb_object_keys(e.props) k
                         where e.name in ('call_connected','qualified_call','soa_signed','application_submitted','enrollment_effective')
                           and k not in ('line','direction','duration_bucket','source_channel','method','product_type_group')),
  'events past the form use only the allow-listed props');

-- ── append-only still holds ──────────────────────────────────────────────
select t.fails($$update lp.calls set duration_seconds = 1$$, '%append-only%', 'calls stay append-only');
select t.fails($$delete from lp.soa_records$$, '%append-only%', 'SOAs stay append-only');
select t.fails($$update lp.enrollments set status = 'rejected'$$, '%append-only%', 'enrollments stay append-only');

select t.ok(true, 'ALL LP AGENT FORM TESTS PASSED');
