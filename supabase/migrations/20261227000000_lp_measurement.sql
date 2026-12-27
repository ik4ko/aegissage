-- =====================================================================
-- Lead pipeline PR-08: measurement. Outbox → GA4 Measurement Protocol,
-- Google Ads offline conversion rows (CSV, uploaded by hand), the T-xx
-- rules table + evaluator, and the 07:30 ET daily report.
-- Depends on PR-01..PR-07 migrations. Not applied anywhere (G6): Erekle
-- merges, then applies on a Supabase branch first.
--
-- What this does
--  1. app_config.measurement: which events go where, retry backoff, rule
--     cadence, report time. Plus two small bookkeeping tables:
--       job_runs   one row per "send at most once" job (daily report,
--                  rule alert, dead-letter alert)
--       job_state  last run time of a recurring job (the rule evaluator)
--     Neither holds PII.
--  2. Every new lp.events row writes its outbox rows in the same
--     transaction (trigger), with a STRIPPED payload (spec §4):
--       ga4             lead_qualified → qualify_lead, qualified_call →
--                       qualified_call. Params: source_channel, campaign,
--                       line only. lead_submitted is NOT sent: the browser
--                       already sends GA4 generate_lead after every stored
--                       form (lib/analytics.ts), so a server copy would
--                       count every lead twice (K-11 in the README).
--                       Test events go to GA4's validation endpoint only.
--       google_offline  lead_submitted, lead_qualified, qualified_call,
--                       application_submitted, only when the lead arrived
--                       with a gclid. GCLID + conversion name + time +
--                       value 0, nothing else (no enhanced conversions).
--                       Test rows are built and marked skipped_policy:
--                       never uploaded (acceptance step 10).
--       meta_capi       nothing yet (PR-13, after the dataset check).
--  3. Drain (service role): outbox_claim / outbox_result. Backoff 1, 2, 4,
--     ... 128 min, 8 attempts, then dead. A 4xx is dead at once. A send
--     that never reports back is dead, not resent (GA4 has no dedupe, and
--     an honest count beats a double one). One alert email per destination
--     per day when something dies (outbox_dead_alerts).
--  4. Rules as data: EXP-100-TEST (blocked until PR-09's acceptance run)
--     and T-01p..T-08p, PROVISIONAL (K-01). lp.evaluate_rules() computes
--     each metric from a fixed list (no SQL from config), honours the
--     minimum sample (E-04), writes rule_evaluations when a result changes
--     plus one snapshot per rule per day, and NEVER touches campaigns or
--     budgets (G3). Spend, impressions and CPQC are not recorded yet, so
--     T-01p, T-07p, T-08p report "no_data"; T-07p stays inactive until
--     the P1 max CPQC exists.
--  5. Daily report: lp.funnel(from, to) aggregates (no PII, no test
--     leads: acceptance step 11), lp.daily_report(day), lp.report_claim()
--     = due at 07:30 ET for yesterday, exactly once.
--  6. Agent functions (agent + TOTP): agent_measurement (counts, pending
--     offline rows), agent_offline_mark_uploaded, agent_outbox_replay.
--     Both writes are audited.
--  7. pg_cron job lp-measure-tick every 5 minutes → /api/internal/measure
--     (Vault: measure_tick_url, measure_tick_secret; does nothing until
--     both exist).
--  8. Grants: every lp function closed again, then the explicit list
--     (PR-06 rule: every lp migration ends with the same revoke + grants).
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. Config + bookkeeping
-- ---------------------------------------------------------------------
insert into lp.app_config(key, value, updated_by) values
 ('measurement', '{
    "ga4": {"enabled": true,
            "event_names": {"lead_qualified": "qualify_lead", "qualified_call": "qualified_call"},
            "max_age_hours": 72},
    "google_offline": {"enabled": true,
            "events": ["lead_submitted", "lead_qualified", "qualified_call", "application_submitted"]},
    "meta_capi": {"enabled": false},
    "backoff_minutes": [1, 2, 4, 8, 16, 32, 64, 128],
    "in_flight_stale_minutes": 10,
    "rules_every_minutes": 15,
    "report": {"tz": "America/New_York", "send_after": "07:30", "test_days": 10, "max_attempts": 3}
  }', 'migration:pr-08')
on conflict (key) do nothing;

alter table lp.event_outbox add column if not exists created_at timestamptz not null default now();
alter table lp.event_outbox add column if not exists dead_at timestamptz;
create index if not exists outbox_due_idx on lp.event_outbox(destination, status, next_attempt_at);

create table if not exists lp.job_runs (
  key                 text primary key check (key ~ '^(daily-report|daily-report-now|rule-alert|dead-alert):[A-Za-z0-9:_.-]{1,80}$'),
  started_at          timestamptz not null default now(),
  attempts            integer not null default 1,
  finished_at         timestamptz,
  outcome             text check (outcome in ('sent','failed','skipped')),
  provider_message_id text
);
comment on table lp.job_runs is 'PR-08: one row per at-most-once job (daily report, alerts). No PII.';

create table if not exists lp.job_state (
  job         text primary key,
  last_run_at timestamptz not null,
  detail      jsonb not null default '{}'
);

do $$ declare t text; begin
  foreach t in array array['job_runs','job_state'] loop
    execute format('alter table lp.%I enable row level security', t);
    execute format('alter table lp.%I force row level security', t);
    if not exists (select 1 from pg_policies where schemaname = 'lp' and tablename = t and policyname = 'agent_read') then
      execute format('create policy agent_read on lp.%I for select to authenticated using (lp.is_admin())', t);
    end if;
  end loop;
end $$;

-- At most once: true = this caller owns the job now. A failed job may be
-- claimed again until max attempts; a claimed job that never reports back
-- is never claimed again (no double email).
create or replace function lp.job_claim(p_key text, p_max_attempts integer default 3) returns boolean
language plpgsql security definer set search_path = lp, public as $$
declare n int;
begin
  insert into job_runs(key) values (p_key) on conflict (key) do nothing;
  get diagnostics n = row_count;
  if n = 1 then return true; end if;
  update job_runs set attempts = attempts + 1, started_at = now(), outcome = null, finished_at = null
   where key = p_key and outcome = 'failed' and attempts < greatest(1, p_max_attempts);
  get diagnostics n = row_count;
  return n = 1;
end $$;

create or replace function lp.job_record(p_key text, p_outcome text, p_message_id text default null) returns void
language plpgsql security definer set search_path = lp, public as $$
begin
  if p_outcome not in ('sent','failed','skipped') then
    raise exception 'job outcome must be sent, failed or skipped' using errcode = '22023';
  end if;
  update job_runs set outcome = p_outcome, finished_at = now(), provider_message_id = left(p_message_id, 120)
   where key = p_key and outcome is null;
end $$;

-- ---------------------------------------------------------------------
-- 2. Outbox rows for every new event (stripped payloads)
-- ---------------------------------------------------------------------
create or replace function lp.outbox_gclid(p_lead uuid) returns text
language sql stable security definer set search_path = lp, public as $$
  select gclid from attribution_touches
   where lead_id = p_lead and gclid ~ '^[A-Za-z0-9_-]{10,200}$'
   order by touched_at desc limit 1;
$$;

create or replace function lp.on_event_outbox() returns trigger
language plpgsql security definer set search_path = lp, public as $$
declare cfg jsonb; ga4_name text; g text; on_ boolean;
begin
  select value into cfg from app_config where key = 'measurement';
  if cfg is null then return new; end if;

  -- GA4: allow-listed params only. client_id is the event id: GA4 needs
  -- one, and the browser's id is not captured (no cross-device stitching).
  ga4_name := cfg->'ga4'->'event_names'->>new.name;
  if ga4_name is not null then
    on_ := coalesce((cfg->'ga4'->>'enabled')::boolean, false);
    insert into event_outbox(event_id, destination, payload, status, last_error)
    values (new.id, 'ga4',
            jsonb_build_object('event_name', ga4_name, 'client_id', new.id::text,
              'occurred_at', new.occurred_at, 'is_test', new.is_test,
              'params', jsonb_strip_nulls(jsonb_build_object(
                 'source_channel', left(new.props->>'source_channel', 100),
                 'campaign', left(new.props->>'utm_campaign', 100),
                 'line', new.props->>'line'))),
            case when on_ then 'pending' else 'skipped_policy' end,
            case when on_ then null else 'ga4 off in app_config.measurement' end)
    on conflict (event_id, destination) do nothing;
  end if;

  -- Google Ads offline conversion: only with a gclid; GCLID + name + time.
  if new.lead_id is not null and coalesce(cfg->'google_offline'->'events', '[]'::jsonb) ? new.name then
    g := lp.outbox_gclid(new.lead_id);
    if g is not null then
      on_ := coalesce((cfg->'google_offline'->>'enabled')::boolean, false) and not new.is_test;
      insert into event_outbox(event_id, destination, payload, status, last_error)
      values (new.id, 'google_offline',
              jsonb_build_object('conversion', new.name, 'gclid', g, 'occurred_at', new.occurred_at,
                                 'value', 0, 'currency', 'USD', 'is_test', new.is_test),
              case when on_ then 'pending' else 'skipped_policy' end,
              case when new.is_test then 'test lead: row built, never uploaded'
                   when not on_ then 'google_offline off in app_config.measurement' end)
      on conflict (event_id, destination) do nothing;
    end if;
  end if;
  return new;
end $$;

drop trigger if exists on_event_outbox on lp.events;
create trigger on_event_outbox after insert on lp.events
  for each row execute function lp.on_event_outbox();

-- ---------------------------------------------------------------------
-- 3. Drain (service role)
-- ---------------------------------------------------------------------
create or replace function lp.outbox_claim(p_destination text, p_limit integer default 25, p_now timestamptz default now())
returns setof jsonb
language plpgsql security definer set search_path = lp, public as $$
declare cfg jsonb; stale int; maxage int;
begin
  if p_destination is distinct from 'ga4' then
    raise exception 'only ga4 is sent by the server (google_offline is a CSV, meta_capi is PR-13)' using errcode = '22023';
  end if;
  select value into cfg from app_config where key = 'measurement';
  stale  := coalesce((cfg->>'in_flight_stale_minutes')::int, 10);
  maxage := coalesce((cfg->'ga4'->>'max_age_hours')::int, 72);

  update event_outbox
     set status = 'dead', dead_at = p_now,
         last_error = 'no result within ' || stale || ' min; not resent (a resend could count it twice)'
   where destination = p_destination and status = 'in_flight'
     and next_attempt_at < p_now - make_interval(mins => stale);

  update event_outbox o
     set status = 'dead', dead_at = p_now, last_error = 'older than ' || maxage || ' h: GA4 no longer accepts it'
    from events e
   where e.id = o.event_id and o.destination = p_destination and o.status in ('pending','failed')
     and e.occurred_at < p_now - make_interval(hours => maxage);

  return query
  with c as (
    select o.id from event_outbox o
     where o.destination = p_destination and o.status in ('pending','failed')
       and o.next_attempt_at <= p_now and o.attempts < o.max_attempts
     order by o.next_attempt_at
     limit greatest(1, least(coalesce(p_limit, 25), 100))
     for update skip locked)
  update event_outbox o
     set status = 'in_flight', attempts = o.attempts + 1, next_attempt_at = p_now
    from c where o.id = c.id
  returning jsonb_build_object('id', o.id, 'attempt', o.attempts, 'payload', o.payload);
end $$;

-- p_outcome: delivered | retry (5xx, network) | invalid (4xx, validation)
create or replace function lp.outbox_result(p_id uuid, p_outcome text, p_error text default null, p_now timestamptz default now())
returns text
language plpgsql security definer set search_path = lp, public as $$
declare r lp.event_outbox; mins int; err text := left(regexp_replace(coalesce(p_error, ''), '[^A-Za-z0-9 :._/()-]', '', 'g'), 300);
begin
  if p_outcome not in ('delivered','retry','invalid') then
    raise exception 'outbox outcome must be delivered, retry or invalid' using errcode = '22023';
  end if;
  select * into r from event_outbox where id = p_id for update;
  if not found or r.status <> 'in_flight' then return 'ignored'; end if;
  if p_outcome = 'delivered' then
    update event_outbox set status = 'delivered', delivered_at = p_now, last_error = null where id = p_id;
    return 'delivered';
  end if;
  if p_outcome = 'invalid' or r.attempts >= r.max_attempts then
    update event_outbox set status = 'dead', dead_at = p_now, last_error = nullif(err, '') where id = p_id;
    return 'dead';
  end if;
  select coalesce((value->'backoff_minutes'->>(r.attempts - 1))::int, 128) into mins
    from app_config where key = 'measurement';
  update event_outbox set status = 'failed', next_attempt_at = p_now + make_interval(mins => coalesce(mins, 128)),
         last_error = nullif(err, '')
   where id = p_id;
  return 'failed';
end $$;

-- One alert per destination per (ET) day, claimed here.
create or replace function lp.outbox_dead_alerts(p_now timestamptz default now()) returns setof jsonb
language plpgsql security definer set search_path = lp, public as $$
declare d date := (p_now at time zone 'America/New_York')::date; r record; k text;
begin
  for r in select destination, count(*) n, (array_agg(last_error order by dead_at desc))[1] err
             from event_outbox
            where status = 'dead' and dead_at >= (d::timestamp at time zone 'America/New_York')
            group by destination order by destination loop
    k := 'dead-alert:' || r.destination || ':' || d;
    if lp.job_claim(k, 3) then
      return next jsonb_build_object('key', k, 'destination', r.destination, 'dead_today', r.n, 'last_error', r.err);
    end if;
  end loop;
end $$;

-- ---------------------------------------------------------------------
-- 4. Funnel aggregates (shared by rules and the report). No PII, no tests.
-- ---------------------------------------------------------------------
-- Minutes inside staffed hours between two moments (spec §6: the clock
-- pauses outside them). At most 62 days are walked.
create or replace function lp.staffed_minutes(p_from timestamptz, p_to timestamptz) returns numeric
language plpgsql stable security definer set search_path = lp, public as $$
declare tz text := coalesce((select value->>'tz' from app_config where key = 'staffed_hours'), 'America/New_York');
        d date; last_d date; w tstzrange; seg tstzrange; total numeric := 0;
begin
  if p_from is null or p_to is null or p_to <= p_from then return 0; end if;
  d := (p_from at time zone tz)::date;
  last_d := least((p_to at time zone tz)::date, d + 62);
  while d <= last_d loop
    w := lp.staffed_window(d);
    if w is not null then
      seg := w * tstzrange(p_from, p_to, '[)');
      if not isempty(seg) then total := total + extract(epoch from upper(seg) - lower(seg)) / 60; end if;
    end if;
    d := d + 1;
  end loop;
  return round(total, 2);
end $$;

-- The running test's window, else the last report.test_days days.
create or replace function lp.metric_window(p_now timestamptz default now()) returns tstzrange
language sql stable security definer set search_path = lp, public as $$
  select coalesce(
    (select tstzrange(e.start_date::timestamp at time zone 'America/New_York',
                      greatest(e.start_date::timestamp at time zone 'America/New_York',
                               least(p_now, coalesce((e.end_date + 1)::timestamp at time zone 'America/New_York', p_now))), '[)')
       from experiments e where e.status = 'running' and e.start_date is not null
      order by e.start_date desc limit 1),
    tstzrange(p_now - make_interval(days => coalesce(
      (select (value->'report'->>'test_days')::int from app_config where key = 'measurement'), 10)), p_now, '[)'));
$$;

create or replace function lp.funnel(p_from timestamptz, p_to timestamptz, p_now timestamptz default now()) returns jsonb
language plpgsql stable security definer set search_path = lp, public as $$
declare ev jsonb; ld jsonb; sp jsonb; mc jsonb; cr jsonb; clock timestamptz := least(p_now, p_to);
begin
  select jsonb_build_object(
      'leads_submitted',    count(*) filter (where name = 'lead_submitted'),
      'leads_qualified',    count(*) filter (where name = 'lead_qualified'),
      'connected_calls_60', count(*) filter (where name = 'call_connected' and props->>'duration_bucket' in ('60-299','300+')),
      'qualified_calls',    count(*) filter (where name = 'qualified_call'),
      'soas',               count(*) filter (where name = 'soa_signed'),
      'applications',       count(*) filter (where name = 'application_submitted'))
    into ev
    from events where not is_test and occurred_at >= p_from and occurred_at < p_to;

  -- Leads that came through the new intake (no legacy backfill, no tests).
  select jsonb_build_object(
      'leads',         count(*),
      'out_of_geo',    count(*) filter (where not geo_in_scope),
      'fraud_flagged', count(*) filter (where fraud_score >= 50))
    into ld
    from leads
   where not is_test and legacy_contact_id is null and intake_path <> 'legacy_backfill'
     and created_at >= p_from and created_at < p_to;

  -- Time to first call attempt, staffed minutes. A lead not called yet counts
  -- with the time it has waited so far (otherwise waiting would look fast).
  with s as (
    select lp.staffed_minutes(l.created_at, coalesce(a.first_at, clock)) m, a.first_at is not null attempted
      from leads l
      left join lateral (select min(ce.occurred_at) first_at from contact_events ce
                          where ce.lead_id = l.id and ce.channel = 'call' and ce.direction = 'outbound'
                            and ce.purpose in ('first_attempt','retry') and ce.outcome is distinct from 'blocked') a on true
     where not l.is_test and l.legacy_contact_id is null and l.intake_path <> 'legacy_backfill'
       and l.is_duplicate_of is null and l.fraud_score < 50
       and l.created_at >= p_from and l.created_at < p_to)
  select jsonb_build_object('n', count(*), 'attempted', count(*) filter (where attempted),
           'p50_min', round(percentile_cont(0.5) within group (order by m)::numeric, 1),
           'p90_min', round(percentile_cont(0.9) within group (order by m)::numeric, 1))
    into sp from s;

  -- Missed public-line calls: inbound, nobody talked, and not called back
  -- within 15 staffed minutes (spec §6).
  select jsonb_build_object('inbound', count(*), 'missed', count(*) filter (where missed))
    into mc
    from (select (not c.connected_human
                  and not exists (select 1 from calls_current x
                                   where c.lead_id is not null and x.lead_id = c.lead_id and x.id <> c.id
                                     and (x.direction = 'outbound' or x.connected_human)
                                     and x.started_at >= c.started_at
                                     and lp.staffed_minutes(c.started_at, x.started_at) <= 15)
                  and not exists (select 1 from contact_events ce
                                   where c.lead_id is not null and ce.lead_id = c.lead_id and ce.channel = 'call'
                                     and ce.direction = 'outbound' and ce.outcome is distinct from 'blocked'
                                     and ce.occurred_at >= c.started_at
                                     and lp.staffed_minutes(c.started_at, ce.occurred_at) <= 15)) missed
            from calls_current c left join leads l on l.id = c.lead_id
           where c.line = 'public' and c.direction = 'inbound' and not coalesce(l.is_test, false)
             and c.started_at >= p_from and c.started_at < p_to) q;

  -- Creatives by utm_content (our own ad ids, never personal).
  select coalesce(jsonb_agg(jsonb_build_object('utm_content', k, 'submitted', s, 'qualified', q)
                            order by q desc, s desc, k), '[]')
    into cr
    from (select left(props->>'utm_content', 80) k,
                 count(*) filter (where name = 'lead_submitted') s,
                 count(*) filter (where name = 'lead_qualified') q
            from events
           where not is_test and name in ('lead_submitted','lead_qualified')
             and coalesce(props->>'utm_content', '') <> ''
             and occurred_at >= p_from and occurred_at < p_to
           group by 1) z;

  return ev || ld || jsonb_build_object('speed', sp, 'missed_calls', mc, 'creatives', cr,
           'spend_usd', null, 'impressions', null, 'from', p_from, 'to', p_to);
end $$;

-- ---------------------------------------------------------------------
-- 5. Experiment + rules (PROVISIONAL until the P1 numbers exist, K-01)
-- ---------------------------------------------------------------------
insert into lp.experiments(id, hypothesis, budget_cap, status) values
 ('EXP-100-TEST',
  '$100 Meta test, NJ + NY: paid clicks become qualified calls within the speed-to-lead SLA. Proves the pipeline, not channel economics.',
  100, 'blocked_acceptance')
on conflict (id) do nothing;

insert into lp.experiment_rules(rule_id, experiment_id, description, metric_sql, comparator, threshold,
                                min_sample, sample_metric, action, provisional, active) values
 ('T-01p','EXP-100-TEST','A creative spent $25 or more with no qualified lead',
  'creative_spend_without_lq','>=',25,25,'spend_usd','recommend_kill_creative',true,true),
 ('T-02p','EXP-100-TEST','Fewer than 40% of leads qualify (traffic quality)',
  'lq_rate','<',0.40,10,'leads_submitted','recommend_pause',true,true),
 ('T-03p','EXP-100-TEST','More than 20% of public-line calls missed (fix ops, not ads)',
  'missed_call_rate','>',0.20,5,'inbound_calls','recommend_fix_ops',true,true),
 ('T-04p','EXP-100-TEST','More than 25% of leads look like fraud',
  'fraud_share','>',0.25,8,'leads','recommend_pause',true,true),
 ('T-05p','EXP-100-TEST','Slowest 10% of leads waited more than 5 staffed minutes for a call',
  'p90_first_attempt_minutes','>',5,5,'leads','recommend_fix_ops',true,true),
 ('T-06p','EXP-100-TEST','More than 20% of leads outside the area served (check ad geo settings)',
  'out_of_geo_share','>',0.20,10,'leads','alert',true,true),
 ('T-07p','EXP-100-TEST','Cost per qualified call at or under the P1 maximum (inactive: P1 number not set)',
  'cpqc','<=',0,5,'qualified_calls','recommend_scale',true,false),
 ('T-08p','EXP-100-TEST','Click or form-start rate beats the benchmark by 30% or more',
  'ctr_lift','>=',0.30,1000,'impressions','recommend_scale',true,true)
on conflict (rule_id) do nothing;

-- Fixed metric list: a rule names one of these, never SQL. Spend and
-- impressions are not recorded yet, so those metrics are null (no_data).
create or replace function lp.rule_metric(p_metric text, f jsonb, out value numeric, out sample integer)
language plpgsql immutable set search_path = lp, public as $$
declare num numeric; den int;
begin
  case p_metric
    when 'lq_rate' then num := (f->>'leads_qualified')::numeric; den := (f->>'leads_submitted')::int;
    when 'missed_call_rate' then num := (f->'missed_calls'->>'missed')::numeric; den := (f->'missed_calls'->>'inbound')::int;
    when 'fraud_share' then num := (f->>'fraud_flagged')::numeric; den := (f->>'leads')::int;
    when 'out_of_geo_share' then num := (f->>'out_of_geo')::numeric; den := (f->>'leads')::int;
    when 'p90_first_attempt_minutes' then
      sample := (f->'speed'->>'n')::int; value := (f->'speed'->>'p90_min')::numeric; return;
    else value := null; sample := null; return;
  end case;
  sample := den;
  value := case when den > 0 then round(num / den, 4) end;
end $$;

create or replace function lp.evaluate_rules(p_now timestamptz default now(), p_force boolean default false) returns jsonb
language plpgsql security definer set search_path = lp, public as $$
declare every int; last_run timestamptz; w tstzrange; f jsonb; r lp.experiment_rules; m record; fired boolean;
        rec text; prev lp.rule_evaluations; result jsonb := '[]'; wrote int := 0;
        today date := (p_now at time zone 'America/New_York')::date;
begin
  perform pg_advisory_xact_lock(hashtext('lp.evaluate_rules'));
  select coalesce((value->>'rules_every_minutes')::int, 15) into every from app_config where key = 'measurement';
  select last_run_at into last_run from job_state where job = 'rules';
  if not p_force and last_run is not null and last_run > p_now - make_interval(mins => coalesce(every, 15)) then
    return jsonb_build_object('ran', false, 'last_run_at', last_run);
  end if;
  insert into job_state(job, last_run_at) values ('rules', p_now)
  on conflict (job) do update set last_run_at = excluded.last_run_at;

  w := lp.metric_window(p_now);
  f := lp.funnel(lower(w), upper(w), p_now);
  for r in select * from experiment_rules where active order by rule_id loop
    m := lp.rule_metric(r.metric_sql, f);
    if m.sample is null then fired := false; rec := 'no_data';
    elsif m.sample < r.min_sample then fired := false; rec := 'below_min_sample';
    elsif m.value is null then fired := false; rec := 'no_data';
    else
      fired := case r.comparator when '<' then m.value < r.threshold when '<=' then m.value <= r.threshold
                                 when '>' then m.value > r.threshold when '>=' then m.value >= r.threshold
                                 else m.value = r.threshold end;
      rec := case when fired then r.action else 'ok' end;
    end if;
    prev := null;
    select * into prev from rule_evaluations where rule_id = r.rule_id order by evaluated_at desc, id desc limit 1;
    if prev.id is null or prev.fired <> fired or prev.recommendation is distinct from rec
       or (prev.evaluated_at at time zone 'America/New_York')::date < today then
      insert into rule_evaluations(rule_id, evaluated_at, metric_value, sample_size, fired, recommendation)
      values (r.rule_id, p_now, m.value, m.sample, fired, rec);
      wrote := wrote + 1;
    end if;
    result := result || jsonb_build_object('rule_id', r.rule_id, 'description', r.description, 'action', r.action,
      'comparator', r.comparator, 'threshold', r.threshold, 'min_sample', r.min_sample,
      'value', m.value, 'sample', m.sample, 'fired', fired,
      'newly_fired', fired and (prev.id is null or not prev.fired), 'recommendation', rec, 'provisional', r.provisional);
  end loop;
  return jsonb_build_object('ran', true, 'day', today, 'from', lower(w), 'to', upper(w), 'written', wrote, 'rules', result);
end $$;

-- ---------------------------------------------------------------------
-- 6. Daily report (07:30 ET, yesterday; aggregates only)
-- ---------------------------------------------------------------------
create or replace function lp.daily_report(p_day date, p_now timestamptz default now()) returns jsonb
language plpgsql stable security definer set search_path = lp, public as $$
declare d_from timestamptz := p_day::timestamp at time zone 'America/New_York';
        d_to timestamptz := (p_day + 1)::timestamp at time zone 'America/New_York';
        clock timestamptz := least(p_now, (p_day + 1)::timestamp at time zone 'America/New_York');
        w tstzrange;
begin
  w := lp.metric_window(clock);
  return jsonb_build_object(
    'day', p_day,
    'yesterday', lp.funnel(d_from, d_to, clock),
    'to_date', lp.funnel(lower(w), upper(w), clock),
    'experiment', (select jsonb_build_object('id', id, 'status', status, 'budget_cap', budget_cap,
                     'start_date', start_date, 'acceptance_test_passed', acceptance_test_passed_at is not null)
                     from experiments where id = 'EXP-100-TEST'),
    'rules', (select coalesce(jsonb_agg(jsonb_build_object('rule_id', r.rule_id, 'description', r.description,
                 'fired', x.fired, 'recommendation', x.recommendation, 'value', x.metric_value,
                 'sample', x.sample_size, 'min_sample', r.min_sample) order by r.rule_id), '[]')
                from experiment_rules r
                join lateral (select * from rule_evaluations e where e.rule_id = r.rule_id
                               order by e.evaluated_at desc, e.id desc limit 1) x on true
               where r.active),
    'test_events_excluded', (select count(*) from events where is_test and occurred_at >= d_from and occurred_at < d_to),
    'outbox', (select coalesce(jsonb_object_agg(k, n), '{}') from
                (select destination || ':' || status k, count(*) n from event_outbox group by 1) z));
end $$;

-- Due once a day after send_after (ET) for yesterday. p_force = send now
-- (preview check), under its own key so it never blocks the real one.
create or replace function lp.report_claim(p_now timestamptz default now(), p_force boolean default false) returns jsonb
language plpgsql security definer set search_path = lp, public as $$
declare cfg jsonb; loc timestamp := p_now at time zone 'America/New_York'; d date; k text;
begin
  select value->'report' into cfg from app_config where key = 'measurement';
  d := loc::date - 1;
  if p_force then
    k := 'daily-report-now:' || to_char(loc, 'YYYY-MM-DD"T"HH24MI');
  else
    if loc::time < coalesce(cfg->>'send_after', '07:30')::time then return null; end if;
    k := 'daily-report:' || d;
  end if;
  if not lp.job_claim(k, coalesce((cfg->>'max_attempts')::int, 3)) then return null; end if;
  return jsonb_build_object('key', k, 'report', lp.daily_report(d, p_now));
end $$;

-- ---------------------------------------------------------------------
-- 7. Agent functions (agent + TOTP only)
-- ---------------------------------------------------------------------
create or replace function lp.agent_measurement() returns jsonb
language plpgsql stable security definer set search_path = lp, public as $$
begin
  if not lp.is_admin() then raise exception 'not an admin with a TOTP-verified session' using errcode = '42501'; end if;
  return jsonb_build_object(
    'outbox', (select coalesce(jsonb_agg(jsonb_build_object('destination', destination, 'status', status, 'n', n)
                 order by destination, status), '[]')
                 from (select destination, status, count(*) n from event_outbox group by 1, 2) z),
    'offline_pending', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'conversion', payload->>'conversion',
                 'gclid', payload->>'gclid', 'occurred_at', payload->>'occurred_at', 'value', payload->'value',
                 'currency', payload->>'currency') order by created_at, id), '[]')
                 from (select * from event_outbox where destination = 'google_offline' and status = 'pending'
                        order by created_at, id limit 500) o),
    'dead', (select coalesce(jsonb_agg(jsonb_build_object('destination', destination, 'n', n, 'last_error', err)), '[]')
               from (select destination, count(*) n, (array_agg(last_error order by dead_at desc))[1] err
                       from event_outbox where status = 'dead' group by 1) z),
    'last_report', (select jsonb_build_object('key', key, 'outcome', outcome, 'at', coalesce(finished_at, started_at))
                      from job_runs where key like 'daily-report%' order by started_at desc limit 1),
    'rules_last_run', (select last_run_at from job_state where job = 'rules'),
    'experiment', (select jsonb_build_object('id', id, 'status', status,
                     'acceptance_test_passed', acceptance_test_passed_at is not null)
                     from experiments where id = 'EXP-100-TEST'));
end $$;

-- After uploading the CSV in Google Ads: mark exactly those rows delivered.
create or replace function lp.agent_offline_mark_uploaded(p_ids uuid[]) returns integer
language plpgsql security definer set search_path = lp, public as $$
declare n int; who text;
begin
  if not lp.is_admin() then raise exception 'not an admin with a TOTP-verified session' using errcode = '42501'; end if;
  if p_ids is null or cardinality(p_ids) = 0 or cardinality(p_ids) > 500 then
    raise exception 'between 1 and 500 rows' using errcode = '22023';
  end if;
  update event_outbox set status = 'delivered', delivered_at = now(), last_error = 'csv uploaded by agent'
   where id = any(p_ids) and destination = 'google_offline' and status = 'pending';
  get diagnostics n = row_count;
  select label into who from admins where user_id = auth.uid();
  insert into audit_log(actor, action, entity, entity_id, detail)
  values ('agent', 'offline_csv_uploaded', 'event_outbox', 'google_offline',
          jsonb_build_object('rows', n, 'asked', cardinality(p_ids), 'by', who, 'user_id', auth.uid()));
  return n;
end $$;

-- Replay = dead → pending, same immutable payload (spec §4). GA4 rows older
-- than 72 h will simply die again: GA4 refuses them.
create or replace function lp.agent_outbox_replay(p_destination text) returns integer
language plpgsql security definer set search_path = lp, public as $$
declare n int; who text;
begin
  if not lp.is_admin() then raise exception 'not an admin with a TOTP-verified session' using errcode = '42501'; end if;
  if p_destination is distinct from 'ga4' then
    raise exception 'only ga4 rows are resent by the server' using errcode = '22023';
  end if;
  update event_outbox set status = 'pending', attempts = 0, next_attempt_at = now(), dead_at = null
   where destination = p_destination and status = 'dead';
  get diagnostics n = row_count;
  select label into who from admins where user_id = auth.uid();
  insert into audit_log(actor, action, entity, entity_id, detail)
  values ('agent', 'outbox_replay', 'event_outbox', p_destination,
          jsonb_build_object('rows', n, 'by', who, 'user_id', auth.uid()));
  return n;
end $$;

-- ---------------------------------------------------------------------
-- 8. pg_cron: every 5 minutes (outbox; rules every 15; report at 07:30 ET)
-- ---------------------------------------------------------------------
create or replace function lp.measure_tick_http() returns void
language plpgsql security definer set search_path = lp, public, vault, extensions as $$
declare u text; s text;
begin
  select decrypted_secret into u from vault.decrypted_secrets where name = 'measure_tick_url';
  select decrypted_secret into s from vault.decrypted_secrets where name = 'measure_tick_secret';
  if u is null or s is null or u !~ '^https://' then return; end if;
  perform net.http_post(url := u, body := '{}'::jsonb,
                        headers := jsonb_build_object('Authorization', 'Bearer ' || s, 'Content-Type', 'application/json'),
                        timeout_milliseconds := 30000);
end $$;

do $$ begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule(jobid) from cron.job where jobname = 'lp-measure-tick';
    perform cron.schedule('lp-measure-tick', '*/5 * * * *', 'select lp.measure_tick_http()');
  else
    raise notice 'pg_cron not installed: lp-measure-tick not scheduled';
  end if;
end $$;

-- ---------------------------------------------------------------------
-- 9. Grants (everything else stays closed)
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
                          lp.job_record(text, text, text)
  to service_role;
