-- =====================================================================
-- Lead pipeline PR-09: pre-launch acceptance run (spec §9) = the SPEND GATE.
-- Depends on PR-01..PR-08 migrations. Not applied anywhere (G6): Erekle
-- merges, then applies.
--
-- What this does
--  1. lp.acceptance_runs: one row per run of scripts/e2e-synthetic.ts.
--     Opened by acceptance_begin(), closed once by acceptance_finish().
--     A closed run is frozen; nothing is ever deleted.
--  2. Service-role functions the script calls. Every one of them works only
--     on the run's own lead, which must be a TEST lead (fictional
--     NXX-555-01xx number, is_test = true):
--       acceptance_begin            preconditions + a fresh fictional number;
--                                   the run id is also the form's intake key
--       acceptance_check            the database half of steps 2, 4, 5, 6, 7,
--                                   9, 10, 11 (read-only)
--       acceptance_quiet_hours      step 8: can_contact() at 22:00 ET
--       acceptance_suppress         step 9: suppression row for the test
--                                   number, then can_contact()
--       acceptance_append_only_probe step 12: UPDATE consent_records must
--                                   raise P0001 (rolled back either way)
--       acceptance_finish           re-checks every database step ITSELF,
--                                   takes only steps the database cannot see
--                                   from the script (1 HTTP 200, 3 browser,
--                                   4 page HTML, 6 ntfy received), and only
--                                   when all 12 pass sets
--                                   experiments.acceptance_test_passed_at.
--  3. The gate itself:
--       experiments.acceptance_test_passed_at can only be set by
--       acceptance_finish() (direct UPDATE refused, even for the service role).
--       An experiment cannot be 'running' without it.
--       A campaign cannot be ENABLED (or active/running/live) while
--       EXP-100-TEST has no passed acceptance run.
--     Starting the test (status → running, start_date) stays Erekle's G3
--     decision; nothing here starts it.
--  4. Grants: every lp function closed again, then the explicit list
--     (PR-06 rule).
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. Runs
-- ---------------------------------------------------------------------
create table if not exists lp.acceptance_runs (
  id            uuid primary key,                 -- = the test form's intake key
  started_at    timestamptz not null default now(),
  base_url      text not null check (base_url ~ '^https?://[A-Za-z0-9.:-]+$'),
  commit_sha    text check (commit_sha ~ '^[0-9a-f]{7,40}$'),
  test_phone    text not null check (test_phone ~ '^\+1[2-9][0-9]{2}55501[0-9]{2}$'),
  finished_at   timestamptz,
  passed        boolean,
  steps         jsonb,                            -- {"1":{"ok":true,"detail":"..."}, ...}; no PII
  constraint finished_complete check ((finished_at is null) = (passed is null) and (finished_at is null) = (steps is null))
);
comment on table lp.acceptance_runs is
  'PR-09: one row per pre-launch acceptance run (spec §9). Test leads only; no PII beyond the fictional number.';

alter table lp.acceptance_runs enable row level security;
alter table lp.acceptance_runs force row level security;
drop policy if exists agent_read on lp.acceptance_runs;
create policy agent_read on lp.acceptance_runs for select to authenticated using (lp.is_admin());

-- Open → closed once, only through acceptance_finish(); never deleted.
create or replace function lp.acceptance_runs_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'acceptance runs are kept' using errcode = 'P0001';
  end if;
  if old.finished_at is not null then
    raise exception 'acceptance run % is closed (frozen)', old.id using errcode = 'P0001';
  end if;
  if coalesce(current_setting('lp.accepting', true), '') <> 'on' then
    raise exception 'acceptance runs are closed only through lp.acceptance_finish()' using errcode = 'P0001';
  end if;
  if new.id <> old.id or new.started_at <> old.started_at or new.base_url <> old.base_url
     or new.test_phone <> old.test_phone or new.commit_sha is distinct from old.commit_sha then
    raise exception 'acceptance run identity cannot change' using errcode = 'P0001';
  end if;
  return new;
end $$;
drop trigger if exists acceptance_runs_guard on lp.acceptance_runs;
create trigger acceptance_runs_guard before update or delete on lp.acceptance_runs
  for each row execute function lp.acceptance_runs_guard();

-- ---------------------------------------------------------------------
-- 3. The gate (experiments + campaigns)
-- ---------------------------------------------------------------------
create or replace function lp.experiments_gate() returns trigger language plpgsql as $$
begin
  if new.acceptance_test_passed_at is distinct from (case when tg_op = 'UPDATE' then old.acceptance_test_passed_at end)
     and coalesce(current_setting('lp.accepting', true), '') <> 'on' then
    raise exception 'acceptance_test_passed_at is set only by lp.acceptance_finish() after all 12 steps pass'
      using errcode = 'P0001';
  end if;
  if new.status = 'running' and new.acceptance_test_passed_at is null then
    raise exception 'experiment % cannot run: no passed acceptance run (spec §9 spend gate)', new.id
      using errcode = 'P0001';
  end if;
  return new;
end $$;
drop trigger if exists experiments_gate on lp.experiments;
create trigger experiments_gate before insert or update on lp.experiments
  for each row execute function lp.experiments_gate();

create or replace function lp.campaigns_gate() returns trigger language plpgsql
security definer set search_path = lp, public as $$
begin
  if lower(new.status) in ('enabled','active','running','live')
     and (tg_op = 'INSERT' or lower(old.status) is distinct from lower(new.status))
     and not exists (select 1 from experiments where id = 'EXP-100-TEST' and acceptance_test_passed_at is not null) then
    raise exception 'campaign % cannot be %: the $100 test has no passed acceptance run (spec §9)', new.id, new.status
      using errcode = 'P0001';
  end if;
  return new;
end $$;
drop trigger if exists campaigns_gate on lp.campaigns;
create trigger campaigns_gate before insert or update on lp.campaigns
  for each row execute function lp.campaigns_gate();

-- ---------------------------------------------------------------------
-- 2. Service-role functions
-- ---------------------------------------------------------------------

-- The run's lead, which must exist and be a test lead on the run's number.
create or replace function lp.acceptance_lead(p_run uuid) returns lp.leads
language plpgsql stable security definer set search_path = lp, public, extensions as $$
declare r lp.acceptance_runs; l lp.leads;
begin
  select * into r from acceptance_runs where id = p_run;
  if r.id is null then raise exception 'no acceptance run %', p_run using errcode = 'P0002'; end if;
  select * into l from leads where intake_key = p_run::text;
  if l.id is null then return null; end if;
  if not l.is_test or l.phone_e164 is distinct from r.test_phone then
    raise exception 'acceptance run % is attached to a lead that is not its test lead', p_run using errcode = 'P0001';
  end if;
  return l;
end $$;

/*
  Opens a run. Refuses (with a plain reason) when the pipeline cannot pass:
  no phone pepper, consent text not approved or not the one the site shows,
  no EXP-100-TEST row. Picks a fictional NJ number (201/551/973/862-555-01xx)
  no earlier lead has used, so the test lead is never a duplicate.
*/
create or replace function lp.acceptance_begin(p_base_url text, p_commit text,
                                               p_consent_version text, p_consent_sha256 text)
returns jsonb language plpgsql security definer set search_path = lp, public, vault, extensions as $$
declare v lp.consent_text_versions; run uuid := gen_random_uuid(); phone text;
        et timestamp := now() at time zone 'America/New_York';
        q jsonb := (select value from app_config where key = 'quiet_hours');
begin
  if not exists (select 1 from vault.decrypted_secrets where name = 'phone_pepper' and coalesce(decrypted_secret, '') <> '') then
    raise exception 'Vault secret phone_pepper is missing (README PR-03 setup step 4)' using errcode = 'P0001';
  end if;
  select * into v from consent_text_versions where id = p_consent_version;
  if v.id is null or v.approved_at is null then
    raise exception 'consent text % is not approved yet: approve it at /admin/consent first', p_consent_version
      using errcode = 'P0001';
  end if;
  if v.sha256 <> lower(coalesce(p_consent_sha256, '')) then
    raise exception 'the site shows different consent wording than the approved %', p_consent_version
      using errcode = 'P0001';
  end if;
  if not exists (select 1 from experiments where id = 'EXP-100-TEST') then
    raise exception 'experiment EXP-100-TEST is missing (PR-08 migration)' using errcode = 'P0001';
  end if;

  select c.e164 into phone
    from (select '+1' || ac || '55501' || lpad(n::text, 2, '0') as e164
            from unnest(array['201','551','973','862']) ac, generate_series(0, 99) n) c
   where not exists (select 1 from leads l where l.phone_hash = lp.hash_phone(c.e164) or l.phone_e164 = c.e164)
     and not exists (select 1 from acceptance_runs a where a.test_phone = c.e164)
   order by random() limit 1;
  if phone is null then
    raise exception 'all 400 fictional acceptance numbers are used' using errcode = 'P0001';
  end if;

  insert into acceptance_runs(id, base_url, commit_sha, test_phone)
  values (run, rtrim(p_base_url, '/'), nullif(lower(p_commit), ''), phone);
  insert into audit_log(actor, action, entity, entity_id, detail)
  values ('service:acceptance', 'acceptance_started', 'acceptance_runs', run::text,
          jsonb_build_object('base_url', rtrim(p_base_url, '/'), 'commit', nullif(lower(p_commit), '')));

  return jsonb_build_object(
    'run_id', run, 'phone', phone, 'started_at', now(),
    'et_time', to_char(et, 'HH24:MI'),
    -- Step 7 (Call tap) needs the call window; the script refuses to start outside it.
    'call_window_open', et::time >= (q->>'start')::time and et::time < (q->>'end')::time - interval '30 minutes',
    'quiet_hours', q);
end $$;

-- Read-only: the database half of each step, for the run's lead.
create or replace function lp.acceptance_check(p_run uuid) returns jsonb
language plpgsql stable security definer set search_path = lp, public, extensions as $$
declare
  r lp.acceptance_runs; l lp.leads; c record; v lp.consent_text_versions;
  out jsonb := '{}'; n int; t_email interval; t_push interval; call_ok boolean;
  ga4 jsonb; off jsonb; f jsonb; expect jsonb; win_from timestamptz; s9 jsonb;
begin
  select * into r from acceptance_runs where id = p_run;
  if r.id is null then raise exception 'no acceptance run %', p_run using errcode = 'P0002'; end if;
  l := lp.acceptance_lead(p_run);
  if l.id is null then
    return jsonb_build_object('lead', null, 'detail', 'no lead stored for this run yet');
  end if;

  -- step 2: exactly one grant, approved hash, ip / user agent / page url present
  select count(*) into n from consent_records where lead_id = l.id;
  select * into c from consent_records where lead_id = l.id and kind = 'grant' order by captured_at limit 1;
  select * into v from consent_text_versions where id = c.consent_text_version_id;
  out := out || jsonb_build_object('2', jsonb_build_object(
    'ok', n = 1 and c.id is not null and v.approved_at is not null and c.rendered_text_sha256 = v.sha256
          and c.ip_address is not null and coalesce(c.user_agent, '') <> '' and coalesce(c.page_url, '') <> ''
          and c.checkbox_default_unchecked is true,
    'detail', format('%s consent row(s); version %s %s; hash %s; ip %s; user agent %s; page url %s; boxes unchecked on load %s',
                     n, coalesce(c.consent_text_version_id, '-'),
                     case when v.approved_at is null then 'NOT approved' else 'approved' end,
                     case when c.rendered_text_sha256 = v.sha256 then 'matches' else 'DOES NOT match' end,
                     case when c.ip_address is null then 'missing' else 'present' end,
                     case when coalesce(c.user_agent, '') = '' then 'missing' else 'present' end,
                     case when coalesce(c.page_url, '') = '' then 'missing' else 'present' end,
                     coalesce(c.checkbox_default_unchecked::text, 'not stated'))));

  -- step 4 (database half): the mirror the database senders read
  out := out || jsonb_build_object('4', jsonb_build_object(
    'tpmo_counts', (select value from app_config where key = 'tpmo_counts'),
    'tpmo_version', (select value->>'version' from app_config where key = 'tpmo_disclaimer_text')));

  -- step 5: grade + lead_submitted + lead_qualified (all marked test)
  select count(*) filter (where name = 'lead_submitted') + 10 * count(*) filter (where name = 'lead_qualified'),
         bool_and(is_test)
    into n, call_ok
    from events where lead_id = l.id and name in ('lead_submitted','lead_qualified');
  out := out || jsonb_build_object('5', jsonb_build_object(
    'ok', l.lead_grade is not null and n = 11 and call_ok,
    'detail', format('grade %s; lead_submitted %s; lead_qualified %s; events marked test %s',
                     coalesce(l.lead_grade, 'NOT SET'), n % 10, n / 10, coalesce(call_ok::text, '-'))));

  -- step 6 (database half): [A] URGENT email and push recorded as sent within 10 s
  select occurred_at - l.created_at into t_email from contact_events
   where idempotency_key = 'agent_alert:email:' || l.id and outcome = 'sent';
  select occurred_at - l.created_at into t_push from contact_events
   where idempotency_key = 'agent_alert:push:' || l.id || ':1' and outcome = 'sent';
  out := out || jsonb_build_object('6', jsonb_build_object(
    'ok', t_email is not null and t_email <= interval '10 seconds' and t_push is not null and t_push <= interval '10 seconds',
    'lead_created_at', l.created_at,
    'grade', l.lead_grade,
    'detail', format('agent email %s; push %s',
                     coalesce(round(extract(epoch from t_email)::numeric, 1)::text || ' s after the lead', 'not recorded as sent'),
                     coalesce(round(extract(epoch from t_push)::numeric, 1)::text || ' s after the lead', 'not recorded as sent'))));

  -- step 7: a Call tap row with the gate's result allowed = true
  select count(*) into n from contact_events
   where lead_id = l.id and channel = 'call' and direction = 'outbound' and provider = 'agent_phone'
     and (consent_check_result->>'allowed')::boolean is true;
  out := out || jsonb_build_object('7', jsonb_build_object('ok', n >= 1,
    'detail', case when n >= 1 then 'Call tap recorded; consent check allowed it'
                   else 'no allowed Call tap recorded yet' end));

  -- step 9: suppression row for the test number + can_contact() says suppressed
  s9 := lp.can_contact(l.id, 'call', 'retry');
  select count(*) into n from suppression_list where phone_hash = l.phone_hash and source_ref = 'acceptance:' || p_run;
  out := out || jsonb_build_object('9', jsonb_build_object('ok', n = 1 and s9->>'reason' = 'suppressed',
    'detail', format('%s suppression row(s); can_contact → %s', n, coalesce(s9->>'reason', '-'))));

  -- step 10: GA4 copy accepted by the validation endpoint; Google offline rows built, never uploaded
  select coalesce(jsonb_agg(jsonb_build_object('event', e.name, 'status', o.status,
                                               'test', (o.payload->>'is_test')::boolean)), '[]')
    into ga4
    from events e join event_outbox o on o.event_id = e.id and o.destination = 'ga4' where e.lead_id = l.id;
  select coalesce(jsonb_agg(jsonb_build_object('event', e.name, 'status', o.status, 'gclid', o.payload->>'gclid')), '[]')
    into off
    from events e join event_outbox o on o.event_id = e.id and o.destination = 'google_offline' where e.lead_id = l.id;
  out := out || jsonb_build_object('10', jsonb_build_object(
    'ok', jsonb_array_length(ga4) >= 1
          and not exists (select 1 from jsonb_array_elements(ga4) x where x->>'status' <> 'delivered' or (x->>'test')::boolean is not true)
          and jsonb_array_length(off) >= 2
          and not exists (select 1 from jsonb_array_elements(off) x where x->>'status' <> 'skipped_policy')
          and (select count(distinct x->>'gclid') from jsonb_array_elements(off) x) = 1
          and (select min(x->>'gclid') from jsonb_array_elements(off) x) = lp.outbox_gclid(l.id),
    'ga4', ga4,
    'google_offline', (select coalesce(jsonb_agg(x - 'gclid'), '[]') from jsonb_array_elements(off) x),
    'detail', format('GA4 rows %s (need: all delivered to the validation endpoint); Google offline rows %s (need: ≥ 2, all skipped_policy, the test gclid)',
                     (select coalesce(string_agg((x->>'event') || '=' || (x->>'status'), ', '), 'none') from jsonb_array_elements(ga4) x),
                     (select coalesce(string_agg((x->>'event') || '=' || (x->>'status'), ', '), 'none') from jsonb_array_elements(off) x))));

  -- step 11: the report funnel over the run's window leaves the test lead out,
  -- and a report email went out after the run started.
  -- Expected = what the funnel should count if it ignores this lead: every
  -- other non-test lead's events in the window. If the test lead's events
  -- were counted (is_test lost anywhere), the numbers differ.
  win_from := least(r.started_at, l.created_at) - interval '1 second';
  f := lp.funnel(win_from, now() + interval '1 second');
  select jsonb_build_object(
           'leads_submitted', count(*) filter (where name = 'lead_submitted'),
           'leads_qualified', count(*) filter (where name = 'lead_qualified'),
           'leads', (select count(*) from leads x
                      where x.created_at >= win_from and x.created_at < now() + interval '1 second'
                        and x.id <> l.id and not x.is_test and x.legacy_contact_id is null
                        and x.intake_path <> 'legacy_backfill'))
    into expect
    from events
   where occurred_at >= win_from and occurred_at < now() + interval '1 second'
     and lead_id is distinct from l.id and not is_test;
  select count(*) into n from job_runs
   where key like 'daily-report-now:%' and started_at >= r.started_at and outcome = 'sent';
  out := out || jsonb_build_object('11', jsonb_build_object(
    'ok', (f->>'leads_submitted')::int = (expect->>'leads_submitted')::int
          and (f->>'leads_qualified')::int = (expect->>'leads_qualified')::int
          and (f->>'leads')::int = (expect->>'leads')::int
          and exists (select 1 from events where lead_id = l.id and name = 'lead_submitted'
                        and occurred_at >= win_from)
          and n >= 1,
    'detail', format('report counts %s submitted / %s qualified, expected without the test lead %s / %s; report email sent after the run started: %s',
                     coalesce(f->>'leads_submitted', '?'), coalesce(f->>'leads_qualified', '?'),
                     expect->>'leads_submitted', expect->>'leads_qualified',
                     case when n >= 1 then 'yes' else 'no' end)));

  return jsonb_build_object('lead', jsonb_build_object('id', l.id, 'created_at', l.created_at, 'grade', l.lead_grade,
                                                       'zip3', left(l.zip, 3) || 'xx', 'is_test', l.is_test),
                            'steps', out);
end $$;

-- step 8: the gate at 22:00 ET today. Must run before step 9 (after the
-- suppression the gate answers "suppressed" first). The result is written to
-- audit_log, and acceptance_finish() reads it from there, so the script
-- cannot claim it.
create or replace function lp.acceptance_quiet_hours(p_run uuid) returns jsonb
language plpgsql security definer set search_path = lp, public, extensions as $$
declare l lp.leads; at_ timestamptz; g jsonb; res jsonb;
begin
  l := lp.acceptance_lead(p_run);
  if l.id is null then raise exception 'no lead stored for run %', p_run using errcode = 'P0002'; end if;
  if exists (select 1 from acceptance_runs where id = p_run and finished_at is not null) then
    raise exception 'acceptance run % is closed', p_run using errcode = 'P0001';
  end if;
  at_ := ((now() at time zone 'America/New_York')::date + time '22:00') at time zone 'America/New_York';
  g := lp.can_contact(l.id, 'call', 'first_attempt', at_);
  res := jsonb_build_object('step', 8, 'ok', g->>'reason' = 'quiet_hours', 'at', at_, 'gate', g,
                            'detail', format('can_contact at 22:00 ET → %s', coalesce(g->>'reason', '-')));
  insert into audit_log(actor, action, entity, entity_id, detail)
  values ('service:acceptance', 'acceptance_step', 'acceptance_runs', p_run::text, res);
  return res;
end $$;

-- step 9: suppress the run's fictional number (all channels), then ask the gate.
create or replace function lp.acceptance_suppress(p_run uuid) returns jsonb
language plpgsql security definer set search_path = lp, public, extensions as $$
declare l lp.leads; g jsonb;
begin
  l := lp.acceptance_lead(p_run);
  if l.id is null then raise exception 'no lead stored for run %', p_run using errcode = 'P0002'; end if;
  if exists (select 1 from acceptance_runs where id = p_run and finished_at is not null) then
    raise exception 'acceptance run % is closed', p_run using errcode = 'P0001';
  end if;
  if not exists (select 1 from suppression_list where phone_hash = l.phone_hash and source_ref = 'acceptance:' || p_run) then
    insert into suppression_list(phone_hash, channel, reason, source_ref)
    values (l.phone_hash, 'all', 'verbal_request', 'acceptance:' || p_run);
  end if;
  g := lp.can_contact(l.id, 'call', 'retry');
  return jsonb_build_object('ok', g->>'reason' = 'suppressed', 'gate', g,
                            'detail', format('after suppression can_contact → %s', coalesce(g->>'reason', '-')));
end $$;

-- step 12: try to UPDATE the test lead's consent row. Must raise P0001.
-- The update is inside a sub-block, so it is rolled back whatever happens.
create or replace function lp.acceptance_append_only_probe(p_run uuid) returns jsonb
language plpgsql security definer set search_path = lp, public, extensions as $$
declare l lp.leads; st text; msg text; n int;
begin
  l := lp.acceptance_lead(p_run);
  if l.id is null then raise exception 'no lead stored for run %', p_run using errcode = 'P0002'; end if;
  select count(*) into n from consent_records where lead_id = l.id;
  if n = 0 then
    return jsonb_build_object('ok', false, 'detail', 'no consent row to probe');
  end if;
  begin
    update consent_records set user_agent = user_agent where lead_id = l.id;
    raise exception 'update was allowed' using errcode = 'LPA01';
  exception when others then
    st := sqlstate; msg := sqlerrm;
  end;
  return jsonb_build_object('ok', st = 'P0001', 'sqlstate', st,
                            'detail', format('update lp.consent_records → %s (%s)', st, left(msg, 120)));
end $$;

/*
  Closes a run. The database re-checks every step it can see; the script
  supplies only:
    1  POST /api/intake answered 200 and stored (not spooled)
    3  browser: every consent box on the lead-form pages unchecked on load
    4  page HTML: disclaimer with the counts lib/site.ts says for that route
    6  ntfy: the push arrived on the topic within 10 s (the database half,
       email + push recorded, is re-checked here)
  Passed = all 12 ok. Only a pass sets experiments.acceptance_test_passed_at
  (and moves EXP-100-TEST from blocked_acceptance to draft). A failed run is
  kept and changes nothing. Starting the test stays G3.
*/
create or replace function lp.acceptance_finish(p_run uuid, p_client jsonb) returns jsonb
language plpgsql security definer set search_path = lp, public, extensions as $$
declare
  r lp.acceptance_runs; l lp.leads; chk jsonb; s jsonb := '{}'; k text; ok_all boolean := true;
  cl jsonb := coalesce(p_client, '{}'); q jsonb; p jsonb;
  client_steps text[] := array['1','3','4','6'];
begin
  select * into r from acceptance_runs where id = p_run for update;
  if r.id is null then raise exception 'no acceptance run %', p_run using errcode = 'P0002'; end if;
  if r.finished_at is not null then raise exception 'acceptance run % is already closed', p_run using errcode = 'P0001'; end if;
  if now() - r.started_at > interval '3 hours' then
    raise exception 'acceptance run % is older than 3 hours; start a new one', p_run using errcode = 'P0001';
  end if;

  l := lp.acceptance_lead(p_run);
  if l.id is null then
    s := jsonb_build_object('1', jsonb_build_object('ok', false, 'detail', 'no lead was stored for this run'));
    ok_all := false;
  else
    chk := lp.acceptance_check(p_run)->'steps';
    select detail into q from audit_log
     where action = 'acceptance_step' and entity = 'acceptance_runs' and entity_id = p_run::text
       and detail->>'step' = '8'
     order by id desc limit 1;
    q := coalesce(q, '{"ok":false,"detail":"step 8 was not run"}');
    p := lp.acceptance_append_only_probe(p_run);

    -- 1: the script saw 200; the database confirms the lead exists through the web path.
    s := s || jsonb_build_object('1', jsonb_build_object(
      'ok', coalesce((cl->'1'->>'ok')::boolean, false) and l.intake_path = 'web',
      'detail', concat_ws('; ', left(cl->'1'->>'detail', 200), 'stored via ' || l.intake_path)));
    s := s || jsonb_build_object('2', chk->'2');
    s := s || jsonb_build_object('3', jsonb_build_object('ok', coalesce((cl->'3'->>'ok')::boolean, false),
                                                         'detail', left(cl->'3'->>'detail', 300)));
    s := s || jsonb_build_object('4', jsonb_build_object('ok', coalesce((cl->'4'->>'ok')::boolean, false),
                                                         'detail', left(cl->'4'->>'detail', 300)));
    s := s || jsonb_build_object('5', chk->'5');
    s := s || jsonb_build_object('6', jsonb_build_object(
      'ok', coalesce((cl->'6'->>'ok')::boolean, false) and coalesce((chk->'6'->>'ok')::boolean, false),
      'detail', concat_ws('; ', left(cl->'6'->>'detail', 200), chk->'6'->>'detail')));
    s := s || jsonb_build_object('7', chk->'7');
    s := s || jsonb_build_object('8', jsonb_build_object('ok', q->'ok', 'detail', q->>'detail'));
    s := s || jsonb_build_object('9', chk->'9');
    s := s || jsonb_build_object('10', jsonb_build_object('ok', chk->'10'->'ok', 'detail', chk->'10'->>'detail'));
    s := s || jsonb_build_object('11', chk->'11');
    s := s || jsonb_build_object('12', jsonb_build_object('ok', p->'ok', 'detail', p->>'detail'));
  end if;

  for k in select generate_series(1, 12)::text loop
    if not coalesce((s->k->>'ok')::boolean, false) then ok_all := false; end if;
    if s->k is null then s := s || jsonb_build_object(k, jsonb_build_object('ok', false, 'detail', 'not run')); end if;
  end loop;

  perform set_config('lp.accepting', 'on', true);
  update acceptance_runs set finished_at = now(), passed = ok_all, steps = s where id = p_run;
  if ok_all then
    update experiments
       set acceptance_test_passed_at = now(),
           status = case when status = 'blocked_acceptance' then 'draft' else status end
     where id = 'EXP-100-TEST';
  end if;
  perform set_config('lp.accepting', 'off', true);

  insert into audit_log(actor, action, entity, entity_id, detail)
  values ('service:acceptance', case when ok_all then 'acceptance_passed' else 'acceptance_failed' end,
          'acceptance_runs', p_run::text,
          jsonb_build_object('passed', ok_all, 'base_url', r.base_url, 'commit', r.commit_sha,
                             'failed_steps', (select coalesce(jsonb_agg(k2 order by k2::int), '[]')
                                                from jsonb_object_keys(s) k2 where not coalesce((s->k2->>'ok')::boolean, false))));

  return jsonb_build_object('run_id', p_run, 'passed', ok_all, 'steps', s,
    'experiment', (select jsonb_build_object('id', id, 'status', status,
                     'acceptance_test_passed_at', acceptance_test_passed_at)
                     from experiments where id = 'EXP-100-TEST'));
end $$;
comment on function lp.acceptance_finish is
  'PR-09 spend gate. Re-checks the database steps itself; only a run with all 12 steps green sets experiments.acceptance_test_passed_at.';

-- ---------------------------------------------------------------------
-- 4. Grants (everything else stays closed)
-- ---------------------------------------------------------------------
revoke execute on all functions in schema lp from public, anon, authenticated, service_role;

grant execute on function lp.is_admin() to authenticated;
grant execute on function lp.approve_consent_text(text, text) to authenticated;
grant execute on function lp.agent_lead(uuid), lp.agent_call_attempt(uuid, text), lp.agent_queue(),
                          lp.agent_suppress(uuid, text, text), lp.agent_auto_ack_status(),
                          lp.approve_auto_ack(text, text), lp.disable_auto_ack(),
                          lp.agent_log_call(jsonb), lp.agent_log_soa(jsonb), lp.agent_log_enrollment(jsonb),
                          lp.agent_lead_records(uuid),
                          lp.agent_measurement(), lp.agent_offline_mark_uploaded(uuid[]), lp.agent_outbox_replay(text)
  to authenticated;

grant execute on function lp.intake_lead(jsonb), lp.log_agent_alert(uuid, text, text, text),
                          lp.sync_tpmo_config(jsonb, jsonb, text), lp.tpmo_disclaimer_en(text, boolean),
                          lp.router_due(timestamptz, uuid, text), lp.router_claim(text, uuid),
                          lp.router_record(text, uuid, text, text, text, text), lp.router_expire_claims(timestamptz),
                          lp.outbox_claim(text, integer, timestamptz), lp.outbox_result(uuid, text, text, timestamptz),
                          lp.outbox_dead_alerts(timestamptz), lp.evaluate_rules(timestamptz, boolean),
                          lp.report_claim(timestamptz, boolean), lp.job_claim(text, integer),
                          lp.job_record(text, text, text),
                          lp.acceptance_begin(text, text, text, text), lp.acceptance_check(uuid),
                          lp.acceptance_quiet_hours(uuid), lp.acceptance_suppress(uuid),
                          lp.acceptance_append_only_probe(uuid), lp.acceptance_finish(uuid, jsonb)
  to service_role;
