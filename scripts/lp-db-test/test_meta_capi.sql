-- Lead pipeline PR-13 assertions: Meta Conversions API behind the dataset
-- category check. No rows before the check; check choices; turning on needs
-- a usable check + the note version; payload is fbclid-only; test leads
-- never sent; claim/result; retry with the same event id; 167-hour limit;
-- a new "blocked" check turns sending off; replay; privileges; audit.
-- Runs last, in the same database as the others.
\set QUIET on
set client_min_messages = notice;

-- ── privileges ───────────────────────────────────────────────────────────
set role anon;
select t.fails($$select lp.meta_capi_on()$$, '%permission denied%', 'anon cannot read the Meta switch');
select t.fails($$select lp.agent_set_meta_capi(true, 'x')$$, '%permission denied%', 'anon cannot turn Meta on');
select t.fails($$select lp.agent_meta_record_check('none_shown', 'none', true)$$, '%permission denied%', 'anon cannot record a check');
reset role;
set role authenticated;
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal2"}';
select t.fails($$select lp.outbox_claim('meta_capi')$$, '%permission denied%', 'the agent session cannot drain Meta rows');
select t.fails($$select lp.meta_capi_on()$$, '%permission denied%', 'meta_capi_on is for the server');
set request.jwt.claims = '{"sub":"22222222-2222-2222-2222-222222222222","aal":"aal2"}';
select t.fails($$select lp.agent_meta_status()$$, '%not an admin%', 'non-agent cannot read the Meta status');
select t.fails($$select lp.agent_meta_record_check('none_shown', 'none', true)$$, '%not an admin%', 'non-agent cannot record a check');
select t.fails($$select lp.agent_set_meta_capi(true, 'meta-capi-fbc-only-2026-12-31')$$, '%not an admin%', 'non-agent cannot turn Meta on');
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal1"}';
select t.fails($$select lp.agent_meta_record_check('none_shown', 'none', true)$$, '%not an admin%', 'agent without the TOTP step: refused');
reset request.jwt.claims;
reset role;
set role service_role;
select t.fails($$select lp.agent_set_meta_capi(true, 'meta-capi-fbc-only-2026-12-31')$$, '%permission denied%',
  'the server cannot turn Meta on itself');
reset role;

-- ── default: off, no check, no rows ──────────────────────────────────────
select t.ok((select value->'meta_capi'->>'enabled' = 'false'
               and value->'meta_capi'->'events' = '{"qualified_call":"qualified_call"}'
               and (value->'meta_capi'->>'max_age_hours')::int = 167
               and value->'meta_capi'->>'check_version' = 'meta-capi-fbc-only-2026-12-31'
               and jsonb_typeof(value->'meta_capi'->'dataset_check') = 'null'
               from lp.app_config where key = 'measurement'),
  'config: off, one event (qualified_call), 167 h, note version, no dataset check');
set role service_role;
select t.ok(not lp.meta_capi_on(), 'starts off');
select t.fails($$select lp.outbox_claim('meta_capi')$$, '%dataset check%', 'off: the server sends nothing to Meta');
reset role;

-- Fixture: a real lead from a Meta ad click.
set role service_role;
select lp.intake_lead(jsonb_set(t.payload('k-meta-1', '{"phone":"+12017363001","email":"real-m1@example.com","is_test":false,
  "attribution":{"utm_source":"facebook","utm_campaign":"plan-ending","utm_content":"A03-H2","fbclid":"IwAR-MeTa-FbClId-0099xyz"},
  "source_channel":"meta"}'), '{consent,ip}', '"203.0.116.41"'));
reset role;
create temp table m as select (select id from lp.leads where intake_key = 'k-meta-1') as ml;
grant select on m to authenticated, service_role;

insert into lp.events(name, lead_id, occurred_at, props, is_test, idempotency_key)
values ('qualified_call', (select ml from m), now(), '{"line":"public","source_channel":"meta"}', false, 'test-meta-qc0');
select t.ok(not exists (select 1 from lp.event_outbox where destination = 'meta_capi'),
  'before the check: no Meta row at all, not even skipped');

-- ── the check ────────────────────────────────────────────────────────────
set role authenticated;
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal2"}';
select t.fails($$select lp.agent_set_meta_capi(true, 'meta-capi-fbc-only-2026-12-31')$$, '%record the Meta dataset check first%',
  'on without a check: refused');
select t.fails($$select lp.agent_meta_record_check('medicare', 'none', true)$$, '%category must be%', 'unknown category refused');
select t.fails($$select lp.agent_meta_record_check('none_shown', 'partly', true)$$, '%restriction must be%', 'unknown restriction refused');
select t.fails($$select lp.agent_meta_record_check('none_shown', 'none', null)$$, '%qualified_call event is accepted%', 'accepted must be answered');
select t.ok((lp.agent_meta_record_check('financial_products_services', 'blocked', false))->>'restriction' = 'blocked',
  'a blocked check is recorded');
select t.fails($$select lp.agent_set_meta_capi(true, 'meta-capi-fbc-only-2026-12-31')$$, '%does not accept this event%',
  'blocked: cannot turn on');
select t.ok((lp.agent_meta_record_check('financial_products_services', 'limited', true))->>'qualified_call_accepted' = 'true',
  'a limited check that accepts the event is recorded');
select t.fails($$select lp.agent_set_meta_capi(true)$$, '%confirm the current note%', 'on without the note version: refused');
select t.fails($$select lp.agent_set_meta_capi(true, 'meta-capi-fbc-only-2025-01-01')$$, '%confirm the current note%',
  'on with an old note version: refused');
reset request.jwt.claims;
reset role;

-- A stale check (over 90 days) cannot be used.
update lp.app_config set value = jsonb_set(value, '{meta_capi,dataset_check,recorded_at}', to_jsonb(now() - interval '91 days'))
 where key = 'measurement';
set role authenticated;
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal2"}';
select t.fails($$select lp.agent_set_meta_capi(true, 'meta-capi-fbc-only-2026-12-31')$$, '%out of date%', 'a 91-day-old check: refused');
select lp.agent_meta_record_check('financial_products_services', 'limited', true);
select t.ok(lp.agent_set_meta_capi(true, 'meta-capi-fbc-only-2026-12-31'), 'fresh check + note version → on');
select t.ok(lp.agent_set_meta_capi(true, 'meta-capi-fbc-only-2026-12-31'), 'on → on changes nothing');
create temp table ms as select lp.agent_meta_status() as r;
reset request.jwt.claims;
reset role;
select t.ok((select (r->>'on')::boolean and (r->>'check_usable')::boolean and r->'dataset_check'->>'category' = 'financial_products_services'
               and r->'dataset_check'->>'by' = 'Erekle Niniashvili' and r::text !~ '(FbClId|@|\+1[0-9]{10})' from ms),
  'agent status: on, the check, who; no click ids or contact details');
select t.ok((select count(*) = 1 and bool_and(detail->>'to' = 'true' and detail->>'check_version' = 'meta-capi-fbc-only-2026-12-31'
               and detail->>'by' = 'Erekle Niniashvili') from lp.audit_log where action = 'meta_capi_set'),
  'turning on is audited once (no-op not audited)');
select t.ok((select count(*) = 3 from lp.audit_log where action = 'meta_check_recorded'), 'every recorded check is audited');
select t.ok(not exists (select 1 from lp.event_outbox where destination = 'meta_capi'),
  'turning on does not back-fill earlier events');

-- ── rows while on ────────────────────────────────────────────────────────
insert into lp.events(name, lead_id, occurred_at, props, is_test, idempotency_key)
values ('qualified_call', (select ml from m), now(), '{"line":"public","source_channel":"meta"}', false, 'test-meta-qc1'),
       ('lead_qualified', (select ml from m), now(), '{"source_channel":"meta"}', false, 'test-meta-lq1'),
       ('application_submitted', (select ml from m), now(), '{"product_type_group":"PDP"}', false, 'test-meta-as1');
select t.ok((select count(*) = 1 and bool_and(e.idempotency_key = 'test-meta-qc1' and o.status = 'pending')
               from lp.event_outbox o join lp.events e on e.id = o.event_id where o.destination = 'meta_capi'),
  'only qualified_call makes a Meta row (no lead, no application)');
select t.ok((select array(select jsonb_object_keys(o.payload) order by 1)
                    = array['event_name','fbclid','fbclid_seen_ms','is_test','occurred_at']
               and o.payload->>'fbclid' = 'IwAR-MeTa-FbClId-0099xyz' and o.payload->>'event_name' = 'qualified_call'
               and (o.payload->>'fbclid_seen_ms')::bigint > 1700000000000
               from lp.event_outbox o where o.destination = 'meta_capi'),
  'payload: event name, click id, when the click was seen, time, test flag; nothing else');
select t.ok((select o.payload::text !~ '(@|\+1[0-9]|public|PDP)' from lp.event_outbox o where o.destination = 'meta_capi'),
  'no email, phone, ZIP, line, channel or plan type in the payload');

-- A lead with no fbclid (Google click) makes no Meta row.
insert into lp.events(name, lead_id, occurred_at, props, is_test, idempotency_key)
values ('qualified_call', (select id from lp.leads where intake_key = 'k-g-1'), now(), '{"line":"public","source_channel":"google"}', false, 'test-meta-qc-google');
select t.ok(not exists (select 1 from lp.event_outbox o join lp.events e on e.id = o.event_id
                         where e.idempotency_key = 'test-meta-qc-google' and o.destination = 'meta_capi'),
  'no Meta click id → no Meta row');

-- A test lead from a Meta click: row built, skipped, never claimed.
set role service_role;
select lp.intake_lead(jsonb_set(t.payload('k-meta-t', '{"phone":"+12015550188","email":"test-m@aegissage.com","is_test":true,
  "attribution":{"utm_source":"facebook","fbclid":"IwAR-TeSt-FbClId-0001abc"},"source_channel":"meta"}'), '{consent,ip}', '"203.0.116.42"'));
reset role;
insert into lp.events(name, lead_id, occurred_at, props, is_test, idempotency_key)
values ('qualified_call', (select id from lp.leads where intake_key = 'k-meta-t'), now(), '{"line":"public"}', true, 'test-meta-qct');
select t.ok((select o.status = 'skipped_policy' and o.last_error = 'test lead: row built, never sent'
               from lp.event_outbox o join lp.events e on e.id = o.event_id
              where e.idempotency_key = 'test-meta-qct' and o.destination = 'meta_capi'),
  'test lead: Meta row skipped_policy, never sent');

-- ── claim and result ─────────────────────────────────────────────────────
set role service_role;
select t.ok(lp.meta_capi_on(), 'server sees Meta on');
create temp table mc as select x from lp.outbox_claim('meta_capi', 100) x;
reset role;
select t.ok((select count(*) = 1 and bool_and(x->'payload'->>'is_test' = 'false') from mc), 'claim takes the one real row, not the test row');
set role service_role;
select t.ok((select count(*) = 0 from lp.outbox_claim('meta_capi', 100)), 'a row in flight is not claimed twice');
select t.ok(lp.outbox_result((select (x->>'id')::uuid from mc), 'delivered', null, now(), 'AbCdEf_trace-1') = 'delivered', 'delivered recorded');
reset role;
select t.ok((select status = 'delivered' and provider_ref = 'AbCdEf_trace-1' from lp.event_outbox
              where id = (select (x->>'id')::uuid from mc)), 'Meta fbtrace id stored (provider_ref)');

-- Silent send → tried again with the same row id (the event_id).
insert into lp.events(name, lead_id, occurred_at, props, is_test, idempotency_key)
values ('qualified_call', (select ml from m), now(), '{"line":"recorded","source_channel":"meta"}', false, 'test-meta-qc2');
set role service_role;
create temp table mc2 as select x from lp.outbox_claim('meta_capi', 100) x;
reset role;
update lp.event_outbox set next_attempt_at = now() - interval '20 minutes' where id = (select (x->>'id')::uuid from mc2);
set role service_role;
create temp table mc3 as select x from lp.outbox_claim('meta_capi', 100) x;
reset role;
select t.ok((select count(*) = 1 and bool_and(x->>'id' = (select x->>'id' from mc2) and (x->>'attempt')::int = 2) from mc3),
  'silent send: claimed again, same row id, attempt 2');
select t.ok((select last_error like '%same event id' from lp.event_outbox where id = (select (x->>'id')::uuid from mc3)),
  'the retry reason names the event id');
set role service_role;
select t.ok(lp.outbox_result((select (x->>'id')::uuid from mc3), 'invalid', 'Meta 400 OAuthException 100') = 'dead', 'a 400 is dead at once');
reset role;

-- ── older than 167 hours: dead, never sent ───────────────────────────────
insert into lp.events(name, lead_id, occurred_at, props, is_test, idempotency_key)
values ('qualified_call', (select ml from m), now() - interval '8 days', '{"line":"public","source_channel":"meta"}', false, 'test-meta-old');
set role service_role;
select t.ok((select count(*) = 0 from lp.outbox_claim('meta_capi', 100)), 'an 8-day-old event is not claimed');
reset role;
select t.ok((select o.status = 'dead' and o.last_error = 'older than 167 h: Meta no longer accepts it'
               from lp.event_outbox o join lp.events e on e.id = o.event_id
              where e.idempotency_key = 'test-meta-old' and o.destination = 'meta_capi'),
  'too old → dead with a plain reason');

-- ── replay while on ──────────────────────────────────────────────────────
set role authenticated;
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal2"}';
select t.ok(lp.agent_outbox_replay('meta_capi') = 2, 'on: the two dead Meta rows back to waiting (agent, audited)');
reset request.jwt.claims;
reset role;
select t.ok(exists (select 1 from lp.audit_log where action = 'outbox_replay' and entity_id = 'meta_capi'), 'replay audited');

-- ── a new check that blocks turns sending off at once ────────────────────
set role authenticated;
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal2"}';
select t.ok((lp.agent_meta_record_check('health_wellness', 'blocked', false))->>'turned_off' = 'true',
  'a blocked check while on → turned off');
reset request.jwt.claims;
reset role;
set role service_role;
select t.ok(not lp.meta_capi_on(), 'server sees Meta off');
select t.fails($$select lp.outbox_claim('meta_capi')$$, '%dataset check%', 'off again: nothing is claimed');
reset role;
insert into lp.events(name, lead_id, occurred_at, props, is_test, idempotency_key)
values ('qualified_call', (select ml from m), now(), '{"line":"public","source_channel":"meta"}', false, 'test-meta-qc3');
select t.ok(not exists (select 1 from lp.event_outbox o join lp.events e on e.id = o.event_id
                         where e.idempotency_key = 'test-meta-qc3' and o.destination = 'meta_capi'),
  'off: new events make no Meta row');
set role authenticated;
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal2"}';
select t.fails($$select lp.agent_outbox_replay('meta_capi')$$, '%Meta sending is off%', 'off: no Meta replay');
select t.ok(not lp.agent_set_meta_capi(false), 'off → off');
reset request.jwt.claims;
reset role;
select t.ok((select detail->>'turned_off' = 'true' and detail->>'was_on' = 'true' from lp.audit_log
              where action = 'meta_check_recorded' order by id desc limit 1),
  'the turn-off by the check is in the audit row');

-- GA4 and Google unchanged by the new trigger.
select t.ok((select count(*) = 1 from lp.event_outbox o join lp.events e on e.id = o.event_id
              where e.idempotency_key = 'test-meta-qc3' and o.destination = 'ga4'),
  'GA4 row still written for qualified_call');

select t.ok(true, 'ALL LP META CAPI TESTS PASSED');
