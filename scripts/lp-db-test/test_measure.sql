-- Lead pipeline PR-08 assertions: outbox rows (GA4, Google offline), the
-- drain (claim / result / backoff / dead letter), rules + evaluator, the
-- daily report (acceptance steps 10 and 11), agent functions, privileges.
-- Runs after test.sql, test_intake.sql, test_tpmo.sql, test_router.sql,
-- test_forms.sql in the same database.
\set QUIET on
set client_min_messages = notice;

update lp.app_config set value = '{"tz":"America/New_York","mon":["09:00","18:00"],"tue":["09:00","18:00"],"wed":["09:00","18:00"],"thu":["09:00","18:00"],"fri":["09:00","18:00"],"sat":null,"sun":null,"holidays":[]}'
 where key = 'staffed_hours';

-- ── privileges ───────────────────────────────────────────────────────────
set role anon;
select t.fails($$select lp.outbox_claim('ga4')$$, '%permission denied%', 'anon cannot drain the outbox');
reset role;
set role authenticated;
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal2"}';
select t.fails($$select lp.outbox_claim('ga4')$$, '%permission denied%', 'the agent session cannot drain the outbox');
select t.fails($$select lp.report_claim()$$, '%permission denied%', 'the agent session cannot claim the report');
select t.fails($$select lp.funnel(now() - interval '1 day', now())$$, '%permission denied%', 'funnel is internal');
set request.jwt.claims = '{"sub":"22222222-2222-2222-2222-222222222222","aal":"aal2"}';
select t.fails($$select lp.agent_measurement()$$, '%not an admin%', 'non-agent cannot read measurement');
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal1"}';
select t.fails($$select lp.agent_measurement()$$, '%not an admin%', 'agent without the TOTP step: refused');
reset request.jwt.claims;
reset role;
set role service_role;
select t.fails($$select lp.agent_offline_mark_uploaded(array[gen_random_uuid()])$$, '%permission denied%',
  'service role cannot mark offline rows uploaded');
select t.fails($$select lp.outbox_claim('google_offline')$$, '%only ga4%', 'google_offline is never sent by the server');
reset role;

-- ── step 10 (database half): outbox rows for a test lead with a gclid ────
set role service_role;
select lp.intake_lead(jsonb_set(t.payload('k-m-1', '{"phone":"+12015550181","email":"test-m1@aegissage.com",
  "attribution":{"utm_source":"google","utm_campaign":"plan-ending","utm_content":"G01-H1","gclid":"TeSt-GcLiD-0001abcd"},
  "source_channel":"google"}'), '{consent,ip}', '"203.0.113.21"'));
reset role;
create temp table m as select (select id from lp.leads where intake_key = 'k-m-1') as tl;
grant select on m to authenticated, service_role;

select t.ok((select count(*) = 2 from lp.events where lead_id = (select tl from m) and name in ('lead_submitted','lead_qualified')),
  'fixture: test lead submitted + qualified');
select t.ok(not exists (select 1 from lp.event_outbox o join lp.events e on e.id = o.event_id
                         where e.lead_id = (select tl from m) and e.name = 'lead_submitted' and o.destination = 'ga4'),
  'GA4: lead_submitted is not sent from the server (the browser already sends generate_lead)');
select t.ok((select o.payload->>'event_name' = 'qualify_lead' and o.status = 'pending' and (o.payload->>'is_test')::boolean
               from lp.event_outbox o join lp.events e on e.id = o.event_id
              where e.lead_id = (select tl from m) and e.name = 'lead_qualified' and o.destination = 'ga4'),
  'GA4: lead_qualified → qualify_lead, flagged as test (goes to the validation endpoint only)');
select t.ok((select bool_and(k in ('source_channel','campaign','line')) from lp.event_outbox o
               join lp.events e on e.id = o.event_id, jsonb_object_keys(o.payload->'params') k
              where e.lead_id = (select tl from m) and o.destination = 'ga4'),
  'GA4 params are allow-listed (source_channel, campaign, line)');
select t.ok((select count(*) = 2 and bool_and(o.status = 'skipped_policy' and o.last_error like 'test lead:%never uploaded')
               and bool_and(o.payload->>'gclid' = 'TeSt-GcLiD-0001abcd')
               from lp.event_outbox o join lp.events e on e.id = o.event_id
              where e.lead_id = (select tl from m) and o.destination = 'google_offline'),
  'step 10: Google offline rows built with the test gclid, never uploaded');
select t.ok((select bool_and(o.payload::text !~* '(203\.0\.113|aegissage\.com|pat example|\+1201|07020|plan_ending|"yes")')
               from lp.event_outbox o join lp.events e on e.id = o.event_id where e.lead_id = (select tl from m)),
  'outbox payloads carry no name, email, phone, ZIP, IP, need or Part A/B answer');
select t.ok((select array_agg(k order by k) = array['conversion','currency','gclid','is_test','occurred_at','value']
               from lp.event_outbox o join lp.events e on e.id = o.event_id, jsonb_object_keys(o.payload) k
              where e.lead_id = (select tl from m) and e.name = 'lead_submitted' and o.destination = 'google_offline'),
  'Google offline payload: gclid, conversion, time, value, currency only (no enhanced conversions)');
select t.ok(not exists (select 1 from lp.event_outbox where destination = 'meta_capi'), 'nothing goes to Meta yet (PR-13)');

-- A real lead with a gclid → pending offline row; without one → none.
set role service_role;
select lp.intake_lead(jsonb_set(t.payload('k-m-2', '{"phone":"+12017361234","email":"real-m2@example.com","is_test":false,
  "attribution":{"utm_source":"google","utm_campaign":"plan-ending","utm_content":"G01-H1","gclid":"ReAl-GcLiD-0002abcd"},
  "source_channel":"google"}'), '{consent,ip}', '"203.0.114.22"'));
select lp.intake_lead(jsonb_set(t.payload('k-m-3', '{"phone":"+12017361235","email":"real-m3@example.com","is_test":false,
  "attribution":{"utm_source":"facebook","utm_campaign":"plan-ending","utm_content":"A03-H2","fbclid":"fb3"}}'),
  '{consent,ip}', '"203.0.115.23"'));
reset role;
insert into m select id from lp.leads where intake_key = 'k-m-2';
create temp table m2 as select (select id from lp.leads where intake_key = 'k-m-2') as rl,
                               (select id from lp.leads where intake_key = 'k-m-3') as nl;
grant select on m2 to authenticated, service_role;
select t.ok((select count(*) = 2 and bool_and(o.status = 'pending') from lp.event_outbox o join lp.events e on e.id = o.event_id
              where e.lead_id = (select rl from m2) and o.destination = 'google_offline'),
  'real lead with a gclid: offline rows pending for the CSV');
select t.ok(not exists (select 1 from lp.event_outbox o join lp.events e on e.id = o.event_id
                         where e.lead_id = (select nl from m2) and o.destination = 'google_offline'),
  'no gclid → no Google offline row');

-- ── drain: claim, retry with backoff, dead letter, stale, too old ────────
set role service_role;
create temp table c1 as select x from lp.outbox_claim('ga4', 100) x;
reset role;
select t.ok((select count(*) >= 3 from c1) and not exists (select 1 from lp.event_outbox where destination = 'ga4' and status = 'pending'),
  'claim takes every due GA4 row and marks it in flight');
set role service_role;
select t.ok((select count(*) = 0 from lp.outbox_claim('ga4', 100)), 'a row in flight is not claimed twice');
select lp.outbox_result((x->>'id')::uuid, 'delivered') from c1;
select t.ok(lp.outbox_result((select (x->>'id')::uuid from c1 limit 1), 'delivered') = 'ignored', 'a second result is ignored');
reset role;
select t.ok((select count(*) = (select count(*) from c1) from lp.event_outbox
              where id in (select (x->>'id')::uuid from c1) and status = 'delivered' and delivered_at is not null),
  'delivered rows recorded');

insert into lp.events(name, lead_id, occurred_at, props, is_test, idempotency_key)
values ('qualified_call', (select rl from m2), now(), '{"line":"public","source_channel":"google"}', false, 'test-m-qc1');
select t.ok((select payload->>'event_name' = 'qualified_call' and payload->'params' = '{"line":"public","source_channel":"google"}'
               from lp.event_outbox o join lp.events e on e.id = o.event_id where e.idempotency_key = 'test-m-qc1' and destination = 'ga4'),
  'qualified_call → GA4 qualified_call (line + source only)');
select t.ok((select count(*) = 1 from lp.event_outbox o join lp.events e on e.id = o.event_id
              where e.idempotency_key = 'test-m-qc1' and destination = 'google_offline' and status = 'pending'),
  'qualified_call → Google offline row (real lead with a gclid)');
create temp table qc as select o.id from lp.event_outbox o join lp.events e on e.id = o.event_id
  where e.idempotency_key = 'test-m-qc1' and destination = 'ga4';
grant select on qc to service_role;

set role service_role;
select lp.outbox_claim('ga4', 100);
select t.ok(lp.outbox_result((select id from qc), 'retry', 'HTTP 503') = 'failed', '5xx → failed, retried later');
reset role;
select t.ok((select status = 'failed' and attempts = 1 and next_attempt_at > now() + interval '50 seconds'
                and next_attempt_at < now() + interval '70 seconds' and last_error = 'HTTP 503'
               from lp.event_outbox where id = (select id from qc)),
  'backoff: first retry after 1 minute');
set role service_role;
select t.ok((select count(*) = 0 from lp.outbox_claim('ga4', 100)), 'not due yet: not claimed');
select t.ok((select count(*) = 1 from lp.outbox_claim('ga4', 100, now() + interval '2 minutes')), 'due: claimed again');
select t.ok(lp.outbox_result((select id from qc), 'retry', 'HTTP 500', now() + interval '2 minutes') = 'failed', 'second failure');
reset role;
select t.ok((select attempts = 2 and next_attempt_at > now() + interval '3 minutes 50 seconds'
               from lp.event_outbox where id = (select id from qc)),
  'backoff: second retry after 2 more minutes');
set role service_role;
select lp.outbox_claim('ga4', 100, now() + interval '5 minutes');
select t.ok(lp.outbox_result((select id from qc), 'invalid', 'HTTP 400 <script>bad</script>') = 'dead', '4xx → dead at once');
reset role;
select t.ok((select status = 'dead' and dead_at is not null and last_error !~ '[<>]' from lp.event_outbox where id = (select id from qc)),
  'dead row keeps a cleaned error');

update lp.event_outbox set max_attempts = 2, status = 'failed', attempts = 1, dead_at = null where id = (select id from qc);
set role service_role;
select lp.outbox_claim('ga4', 100, now() + interval '10 minutes');
select t.ok(lp.outbox_result((select id from qc), 'retry', 'HTTP 503', now() + interval '10 minutes') = 'dead',
  'retry after the last attempt → dead');
reset role;

insert into lp.events(name, lead_id, occurred_at, props, is_test, idempotency_key)
values ('lead_qualified', (select rl from m2), now(), '{"source_channel":"google"}', false, 'test-m-lq-stale');
set role service_role;
select lp.outbox_claim('ga4', 100);
select t.ok((select count(*) = 0 from lp.outbox_claim('ga4', 100, now() + interval '11 minutes')), 'stale in-flight row is not resent');
reset role;
select t.ok((select status = 'dead' and last_error like '%not resent%' from lp.event_outbox o join lp.events e on e.id = o.event_id
              where e.idempotency_key = 'test-m-lq-stale' and destination = 'ga4'),
  'a send that never reported back → dead (no double count)');

insert into lp.events(name, lead_id, occurred_at, props, is_test, idempotency_key)
values ('lead_qualified', (select rl from m2), now() - interval '73 hours', '{"source_channel":"google"}', false, 'test-m-lq-old');
set role service_role;
select t.ok((select count(*) = 0 from lp.outbox_claim('ga4', 100)), 'a GA4 row older than 72 h is not sent');
reset role;
select t.ok((select status = 'dead' and last_error like 'older than 72 h%' from lp.event_outbox o join lp.events e on e.id = o.event_id
              where e.idempotency_key = 'test-m-lq-old' and destination = 'ga4'),
  'too old → dead');

set role service_role;
create temp table da as select x from lp.outbox_dead_alerts() x;
reset role;
select t.ok((select count(*) = 1 and (min(x->>'destination')) = 'ga4' and min((x->>'dead_today')::int) >= 3 from da),
  'one dead-letter alert for ga4 today, with the count');
set role service_role;
select t.ok((select count(*) = 0 from lp.outbox_dead_alerts()), 'no second dead-letter alert the same day');
reset role;

-- ── staffed clock ────────────────────────────────────────────────────────
select t.ok(lp.staffed_minutes('2027-01-11 08:00 America/New_York', '2027-01-11 10:00 America/New_York') = 60,
  'staffed minutes: clock starts at 09:00');
select t.ok(lp.staffed_minutes('2027-01-08 17:30 America/New_York', '2027-01-11 09:30 America/New_York') = 60,
  'staffed minutes: Friday evening to Monday morning = 60 (weekend paused)');

-- ── rules ────────────────────────────────────────────────────────────────
select t.ok((select count(*) = 8 and bool_and(provisional) from lp.experiment_rules), 'T-01p..T-08p seeded, all provisional');
select t.ok((select status = 'blocked_acceptance' and acceptance_test_passed_at is null from lp.experiments where id = 'EXP-100-TEST'),
  'the $100 test starts blocked until the acceptance run');
create temp table budget0 as select (select count(*) from lp.campaigns) c, (select count(*) from lp.campaign_budget_changes) b;
set role service_role;
create temp table ev1 as select lp.evaluate_rules(now(), true) as r;
create temp table ev2 as select lp.evaluate_rules(now()) as r;
reset role;
select t.ok((select (r->>'ran')::boolean and jsonb_array_length(r->'rules') = 7 from ev1), 'evaluator runs the 7 active rules');
select t.ok((select not (r->>'ran')::boolean from ev2), 'not again within 15 minutes');
select t.ok((select bool_and(x->>'recommendation' = 'no_data') from ev1, jsonb_array_elements(r->'rules') x
              where x->>'rule_id' in ('T-01p','T-08p')),
  'spend / impressions rules say no_data (not recorded yet)');
select t.ok((select bool_and(x->>'recommendation' = 'below_min_sample' and not (x->>'fired')::boolean)
               from ev1, jsonb_array_elements(r->'rules') x where x->>'rule_id' in ('T-02p','T-03p','T-04p','T-06p')),
  'E-04: no rule fires below its minimum sample');
select t.ok((select count(*) = 7 from lp.rule_evaluations), 'one evaluation row per rule');
set role service_role;
select lp.evaluate_rules(now() + interval '1 minute', true);
reset role;
select t.ok((select count(*) = 7 from lp.rule_evaluations), 'unchanged results the same day write nothing new');

-- 20 out-of-area leads → T-06p fires (alert), once.
insert into lp.leads(zip, state, part_ab, turning_65, need_category, source_channel, geo_in_scope, is_test)
select '19103', 'PA', 'yes', false, 'other', 'facebook', false, false from generate_series(1, 20);
set role service_role;
create temp table ev3 as select lp.evaluate_rules(now() + interval '2 minutes', true) as r;
create temp table ev4 as select lp.evaluate_rules(now() + interval '3 minutes', true) as r;
reset role;
select t.ok((select (x->>'fired')::boolean and (x->>'newly_fired')::boolean and x->>'recommendation' = 'alert'
               from ev3, jsonb_array_elements(r->'rules') x where x->>'rule_id' = 'T-06p'),
  'T-06p fires on out-of-area share > 20% with ≥ 10 leads');
select t.ok((select (x->>'fired')::boolean and not (x->>'newly_fired')::boolean
               from ev4, jsonb_array_elements(r->'rules') x where x->>'rule_id' = 'T-06p'),
  'still firing next run, but not "newly" (one alert)');
select t.ok((select count(*) = 1 from lp.rule_evaluations where rule_id = 'T-06p' and fired), 'the change is written once');
select t.ok((select c = (select count(*) from lp.campaigns) and b = (select count(*) from lp.campaign_budget_changes) from budget0),
  'G3: the evaluator never writes campaigns or budgets');
select t.fails($$update lp.rule_evaluations set fired = false$$, '%append-only%', 'rule evaluations stay append-only');

-- ── daily report (step 11) ───────────────────────────────────────────────
set role service_role;
select t.ok(lp.report_claim(((current_date + 1)::timestamp + time '07:00') at time zone 'America/New_York') is null,
  'report not due before 07:30 ET');
create temp table rp1 as select lp.report_claim(((current_date + 1)::timestamp + time '07:31') at time zone 'America/New_York') as r;
select t.ok(lp.report_claim(((current_date + 1)::timestamp + time '07:45') at time zone 'America/New_York') is null,
  'claimed once: not again');
select lp.job_record((select r->>'key' from rp1), 'failed');
select t.ok(lp.report_claim(((current_date + 1)::timestamp + time '07:50') at time zone 'America/New_York') is not null,
  'a failed send may be retried');
select lp.job_record((select r->>'key' from rp1), 'sent', 'msg-1');
select t.ok(lp.report_claim(((current_date + 1)::timestamp + time '08:30') at time zone 'America/New_York') is null,
  'sent: never again that day');
select t.ok((lp.report_claim(now(), true))->>'key' like 'daily-report-now:%', 'send-now uses its own key');
reset role;
select t.ok((select r->>'key' = 'daily-report:' || current_date and r->'report'->>'day' = current_date::text from rp1),
  'report covers yesterday (ET)');
select t.ok((select (r->'report'->'yesterday'->>'leads') :: int >= 21 from rp1), 'report counts real leads');

create temp table clk as select now() + interval '1 hour' as at;
create temp table before11 as select lp.daily_report(((select at from clk) at time zone 'America/New_York')::date, (select at from clk)) as r;
set role service_role;
select lp.intake_lead(jsonb_set(t.payload('k-m-4', '{"phone":"+12015550184","email":"test-m4@aegissage.com"}'),
  '{consent,ip}', '"203.0.116.24"'));
reset role;
create temp table after11 as select lp.daily_report(((select at from clk) at time zone 'America/New_York')::date, (select at from clk)) as r;
select t.ok((select b.r->'yesterday' = a.r->'yesterday' and b.r->'to_date' = a.r->'to_date' from before11 b, after11 a),
  'step 11: a new test lead leaves every report count unchanged');
select t.ok((select (a.r->>'test_events_excluded')::int > (b.r->>'test_events_excluded')::int from before11 b, after11 a),
  'the report says how many test events it left out');
select t.ok((select r::text !~* '(@|\+1[0-9]{10}|pat example|203\.0\.11|"zip":|gclid)' from after11),
  'report holds aggregates only (no email, phone, name, IP, ZIP, click id)');
select t.ok((select jsonb_array_length(r->'rules') = 7 and r->'experiment'->>'status' = 'blocked_acceptance' from after11),
  'report lists the latest result of each active rule and the test status');

-- ── agent functions ──────────────────────────────────────────────────────
set role authenticated;
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal2"}';
create temp table am as select lp.agent_measurement() as r;
reset request.jwt.claims;
reset role;
grant select on am to authenticated;
select t.ok((select count(*) = 5 and bool_and(x->>'gclid' = 'ReAl-GcLiD-0002abcd')
               from am, jsonb_array_elements(r->'offline_pending') x),
  'agent sees the pending Google offline rows (real lead only)');
set role authenticated;
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal2"}';
select t.ok(lp.agent_offline_mark_uploaded((select array_agg((x->>'id')::uuid) from am, jsonb_array_elements(r->'offline_pending') x)) = 5,
  'mark the uploaded CSV rows delivered');
select t.ok(lp.agent_offline_mark_uploaded((select array_agg((x->>'id')::uuid) from am, jsonb_array_elements(r->'offline_pending') x)) = 0,
  'marking again changes nothing');
select t.fails($$select lp.agent_outbox_replay('google_offline')$$, '%only ga4%', 'replay is for GA4 rows only');
create temp table rpl as select lp.agent_outbox_replay('ga4') as n;
reset request.jwt.claims;
reset role;
select t.ok((select n >= 3 from rpl) and not exists (select 1 from lp.event_outbox where destination = 'ga4' and status = 'dead'),
  'replay: dead GA4 rows back to pending, same payload');
select t.ok((select count(*) >= 2 from lp.audit_log where action = 'offline_csv_uploaded')
            and (select count(*) = 1 from lp.audit_log where action = 'outbox_replay'),
  'agent writes are audited');

select t.ok(true, 'ALL LP MEASUREMENT TESTS PASSED');
