-- =====================================================================
-- Lead pipeline PR-07: agent quick forms (calls, Scope of Appointment,
-- applications/enrollments) and the qualified_call trigger.
-- Depends on PR-01..PR-06 migrations. Not applied anywhere (G6): Erekle
-- merges, then applies on a Supabase branch first.
--
-- What this does
--  1. Idempotency keys on soa_records and enrollments (calls already has
--     one), so a double tap or a resent form writes one row.
--  2. Public line = triage only (C-07: no plan talk on (551) 202-9079).
--     The PR-01 CHECKs stay: a sales-line call needs an SOA (C-08), the
--     disclaimer at <= 60 s and before benefits (C-01), and a Sunfire
--     recording (C-07).
--  3. A trigger on calls: the SOA must be this person's and must be on
--     file before plans were discussed (same day is fine, K-05: no 48-hour
--     wait under the CY2027 rule). Every writer obeys it, not only the form.
--  4. Events past the form (spec §4), written by triggers so every writer
--     produces them exactly once:
--       call_connected   cc:{call}   two-way conversation
--       qualified_call   qc:{call}   connected >= 60 s AND caller confirmed
--                                    Parts A and B AND ZIP in scope
--       soa_signed       soa:{soa}
--       application_submitted as:{enrollment}   status submitted/pending/effective
--       enrollment_effective  ee:{enrollment}   status effective
--     {call} / {enrollment} is the ORIGINAL row of a correction chain, so a
--     correction never counts a second call or a second application.
--     Events carry no PII and no plan or carrier (allow-listed props only).
--  5. Lead status only moves forward: contacted → qualified → soa → enrolled.
--     lp.on_enrollment() now marks the lead enrolled only for a submitted,
--     pending or effective application (a rejected one keeps the 10-year
--     retention but does not say "enrolled").
--  6. Agent functions (signed-in agent with TOTP only): agent_log_call,
--     agent_log_soa, agent_log_enrollment, agent_lead_records. They check
--     everything the CHECKs check, with plain reasons, plus:
--       - an MA or Part D application needs an SOA on file whose scope covers
--         that product (Medigap needs none: it is not MA/Part D marketing);
--       - free-text fields are only opaque references (letters, digits and
--         . _ : / -) and a carrier name (letters, digits, spaces, & . ' / -).
--         There is no notes box anywhere (C-06: no health data).
--  7. Grants: every lp function closed again, then the explicit list
--     (PR-06 rule: every lp migration ends with the same revoke + grants).
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. Idempotency keys
-- ---------------------------------------------------------------------
alter table lp.soa_records add column if not exists idempotency_key text unique;
alter table lp.enrollments add column if not exists idempotency_key text unique;

-- ---------------------------------------------------------------------
-- 2. Public line = triage only (C-07)
-- ---------------------------------------------------------------------
alter table lp.calls add constraint public_is_triage check (line = 'sales' or call_class = 'triage');

-- ---------------------------------------------------------------------
-- 3. SOA on a sales call: this person's, on file before plans were discussed
-- ---------------------------------------------------------------------
create or replace function lp.calls_soa_check() returns trigger
language plpgsql security definer set search_path = lp, public as $$
declare s lp.soa_records;
begin
  if new.soa_id is null then return new; end if;
  select * into s from soa_records where id = new.soa_id;
  if new.lead_id is null or s.lead_id is distinct from new.lead_id then
    raise exception 'soa_other_person: the Scope of Appointment belongs to someone else' using errcode = '23514';
  end if;
  if s.captured_at > new.started_at
       + make_interval(secs => coalesce(new.benefits_discussed_at_seconds, new.duration_seconds)) then
    raise exception 'soa_after_benefits: the Scope of Appointment was recorded after plans were discussed'
      using errcode = '23514';
  end if;
  return new;
end $$;
create trigger calls_soa_check before insert on lp.calls
  for each row execute function lp.calls_soa_check();

-- ---------------------------------------------------------------------
-- 4. Helpers: correction roots, duration bucket, forward-only status
-- ---------------------------------------------------------------------
create or replace function lp.call_root(p_call uuid) returns uuid
language plpgsql stable security definer set search_path = lp, public as $$
declare cur uuid := p_call; nxt uuid; n int := 0;
begin
  loop
    select corrects_id into nxt from calls where id = cur;
    exit when nxt is null;
    cur := nxt; n := n + 1;
    if n > 50 then raise exception 'correction chain too long' using errcode = 'P0001'; end if;
  end loop;
  return cur;
end $$;

create or replace function lp.enrollment_root(p_enr uuid) returns uuid
language plpgsql stable security definer set search_path = lp, public as $$
declare cur uuid := p_enr; nxt uuid; n int := 0;
begin
  loop
    select supersedes_id into nxt from enrollments where id = cur;
    exit when nxt is null;
    cur := nxt; n := n + 1;
    if n > 50 then raise exception 'update chain too long' using errcode = 'P0001'; end if;
  end loop;
  return cur;
end $$;

create or replace function lp.duration_bucket(p_seconds integer) returns text
language sql immutable set search_path = lp, public as $$
  select case when p_seconds < 60 then '0-59' when p_seconds < 300 then '60-299' else '300+' end;
$$;

create or replace function lp.product_type_group(p_type text) returns text
language sql immutable set search_path = lp, public as $$
  select case when p_type in ('MA','MAPD','DSNP','CSNP') then 'MA_PD' when p_type = 'PDP' then 'PDP'
              when p_type = 'MEDIGAP' then 'MEDIGAP' end;
$$;

-- new / contacting / unreachable / closed_no can all move to contacted (they
-- talked to us again); nothing moves backwards; a redacted lead never moves.
create or replace function lp.advance_lead_status(p_lead uuid, p_to text) returns void
language sql security definer set search_path = lp, public as $$
  update leads set status = p_to
   where id = p_lead and status <> 'redacted'
     and array_position(array['new','contacting','unreachable','closed_no','contacted','qualified','soa','enrolled'], status)
       < array_position(array['new','contacting','unreachable','closed_no','contacted','qualified','soa','enrolled'], p_to);
$$;

-- ---------------------------------------------------------------------
-- 5. Event triggers
-- ---------------------------------------------------------------------
create or replace function lp.on_call_events() returns trigger
language plpgsql security definer set search_path = lp, public as $$
declare root uuid; l lp.leads; is_t boolean;
begin
  if not new.connected_human then return new; end if;
  root := lp.call_root(new.id);
  if new.lead_id is not null then select * into l from leads where id = new.lead_id; end if;
  is_t := coalesce(l.is_test, false);

  insert into events(name, lead_id, occurred_at, props, is_test, idempotency_key)
  values ('call_connected', new.lead_id, new.started_at,
          jsonb_build_object('line', new.line, 'direction', new.direction,
                             'duration_bucket', lp.duration_bucket(new.duration_seconds)),
          is_t, 'cc:' || root)
  on conflict (idempotency_key) do nothing;

  -- Spec §4: connected >= 60 s AND caller_confirmed_ab AND zip_in_scope.
  if new.duration_seconds >= 60 and new.caller_confirmed_ab is true and new.zip_in_scope is true then
    insert into events(name, lead_id, occurred_at, props, is_test, idempotency_key)
    values ('qualified_call', new.lead_id, new.started_at,
            jsonb_build_object('line', new.line, 'source_channel', coalesce(l.source_channel, 'unmatched')),
            is_t, 'qc:' || root)
    on conflict (idempotency_key) do nothing;
    if new.lead_id is not null then perform lp.advance_lead_status(new.lead_id, 'qualified'); end if;
  elsif new.lead_id is not null then
    perform lp.advance_lead_status(new.lead_id, 'contacted');
  end if;
  return new;
end $$;
create trigger on_call_events after insert on lp.calls
  for each row execute function lp.on_call_events();

create or replace function lp.on_soa_events() returns trigger
language plpgsql security definer set search_path = lp, public as $$
begin
  insert into events(name, lead_id, occurred_at, props, is_test, idempotency_key)
  values ('soa_signed', new.lead_id, new.captured_at, jsonb_build_object('method', new.method),
          coalesce((select is_test from leads where id = new.lead_id), false), 'soa:' || new.id)
  on conflict (idempotency_key) do nothing;
  perform lp.advance_lead_status(new.lead_id, 'soa');
  return new;
end $$;
create trigger on_soa_events after insert on lp.soa_records
  for each row execute function lp.on_soa_events();

create or replace function lp.on_enrollment_events() returns trigger
language plpgsql security definer set search_path = lp, public as $$
declare root uuid; is_t boolean; props jsonb;
begin
  root := lp.enrollment_root(new.id);
  is_t := coalesce((select is_test from leads where id = new.lead_id), false);
  props := jsonb_build_object('product_type_group', lp.product_type_group(new.product_type));
  if new.status in ('submitted','pending','effective') then
    insert into events(name, lead_id, occurred_at, props, is_test, idempotency_key)
    values ('application_submitted', new.lead_id, coalesce(new.application_submitted_at, new.recorded_at),
            props, is_t, 'as:' || root)
    on conflict (idempotency_key) do nothing;
  end if;
  if new.status = 'effective' then
    insert into events(name, lead_id, occurred_at, props, is_test, idempotency_key)
    values ('enrollment_effective', new.lead_id,
            coalesce((new.effective_date::timestamp at time zone 'America/New_York'), new.recorded_at),
            props, is_t, 'ee:' || root)
    on conflict (idempotency_key) do nothing;
  end if;
  return new;
end $$;
create trigger on_enrollment_events after insert on lp.enrollments
  for each row execute function lp.on_enrollment_events();

-- PR-01's trigger, narrowed: every enrollment record keeps the lead for 10
-- years; only a live application marks the lead enrolled.
create or replace function lp.on_enrollment() returns trigger
language plpgsql security definer set search_path = lp, public as $$
begin
  update leads set retention_class = 'enrolled',
         retention_until = greatest(retention_until, current_date + interval '10 years')
   where id = new.lead_id;
  if new.status in ('submitted','pending','effective') then
    perform lp.advance_lead_status(new.lead_id, 'enrolled');
  end if;
  insert into audit_log(actor, action, entity, entity_id, detail)
   values ('trigger','retention_upgrade','lead',new.lead_id::text,
           jsonb_build_object('reason','enrollment','enrollment_id',new.id));
  return new;
end $$;

-- ---------------------------------------------------------------------
-- 6. Agent functions
-- ---------------------------------------------------------------------
create or replace function lp.agent_years(p_kind text) returns integer
language sql stable security definer set search_path = lp, public as $$
  select coalesce((select (value->>p_kind)::int from app_config where key = 'retention_years'),
                  case when p_kind in ('enrollment','soa','sales_call_recording') then 10 else 6 end);
$$;

create or replace function lp.agent_bad(p_code text, p_msg text) returns void
language plpgsql set search_path = lp, public as $$
begin
  raise exception '%: %', p_code, p_msg using errcode = '22023';
end $$;

-- Opaque reference from Sunfire / FMO portal: no spaces, so no sentences.
create or replace function lp.agent_ref_ok(p text) returns boolean
language sql immutable set search_path = lp, public as $$
  select p is null or p ~ '^[A-Za-z0-9._:/-]{1,64}$';
$$;

create or replace function lp.agent_ts(p jsonb, p_field text) returns timestamptz
language plpgsql stable set search_path = lp, public as $$
declare v timestamptz;
begin
  if p->>p_field is null then return null; end if;
  begin v := (p->>p_field)::timestamptz;
  exception when others then perform lp.agent_bad('bad_time', p_field || ' is not a date and time'); end;
  if v > now() + interval '5 minutes' then perform lp.agent_bad('future_time', p_field || ' is in the future'); end if;
  if v < now() - interval '400 days' then perform lp.agent_bad('old_time', p_field || ' is more than 400 days ago'); end if;
  return v;
end $$;

create or replace function lp.agent_key(p jsonb) returns text
language plpgsql immutable set search_path = lp, public as $$
begin
  if coalesce(p->>'key', '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    perform lp.agent_bad('bad_key', 'form key must be a UUID');
  end if;
  return 'agent:' || (p->>'key');
end $$;

/*
  Log a call (public line triage, or the recorded sales line).
  p: key, lead, line, direction, started_at, duration_seconds, connected_human,
     caller_confirmed_ab (true/false/null), zip_in_scope (true/false/null),
     call_class, soa_id, disclaimer_stated_at_seconds,
     benefits_discussed_at_seconds, recording_ref, corrects_id
*/
create or replace function lp.agent_log_call(p jsonb) returns jsonb
language plpgsql security definer set search_path = lp, public, extensions as $$
declare k text; c lp.calls; l lp.leads; v_line text; v_class text; v_start timestamptz; v_dur int;
        v_disc int; v_ben int; v_soa uuid; v_corr uuid; v_ref text; root uuid; allowed_keys text[];
begin
  if not lp.is_admin() then raise exception 'not an admin with a TOTP-verified session' using errcode = '42501'; end if;
  k := lp.agent_key(p);
  allowed_keys := array['key','lead','line','direction','started_at','duration_seconds','connected_human',
    'caller_confirmed_ab','zip_in_scope','call_class','soa_id','disclaimer_stated_at_seconds',
    'benefits_discussed_at_seconds','recording_ref','corrects_id'];
  if exists (select 1 from jsonb_object_keys(p) x where x <> all(allowed_keys)) then
    perform lp.agent_bad('extra_field', 'unexpected field');
  end if;

  select * into c from calls where idempotency_key = k;
  if c.id is not null then
    if c.lead_id is distinct from (p->>'lead')::uuid then perform lp.agent_bad('bad_key', 'form key reused for another person'); end if;
    root := lp.call_root(c.id);
    return jsonb_build_object('call_id', c.id, 'replayed', true, 'events',
      coalesce((select jsonb_agg(name order by name) from events where idempotency_key in ('cc:'||root, 'qc:'||root)), '[]'));
  end if;

  select * into l from leads where id = (p->>'lead')::uuid for update;
  if l.id is null then raise exception 'lead not found' using errcode = 'P0002'; end if;
  if l.status = 'redacted' then perform lp.agent_bad('redacted', 'this person''s details were deleted at their request'); end if;

  v_line := p->>'line';
  if v_line is null or v_line not in ('public','sales') then perform lp.agent_bad('bad_line', 'line must be public or sales'); end if;
  if coalesce(p->>'direction', '') not in ('inbound','outbound') then perform lp.agent_bad('bad_direction', 'inbound or outbound'); end if;
  v_start := lp.agent_ts(p, 'started_at');
  if v_start is null then perform lp.agent_bad('bad_time', 'when the call started is required'); end if;
  if coalesce(jsonb_typeof(p->'duration_seconds'), '') <> 'number' then
    perform lp.agent_bad('bad_duration', 'call length must be 0 to 6 hours, in whole seconds');
  elsif (p->>'duration_seconds')::numeric not between 0 and 21600
     or (p->>'duration_seconds')::numeric <> trunc((p->>'duration_seconds')::numeric) then
    perform lp.agent_bad('bad_duration', 'call length must be 0 to 6 hours, in whole seconds');
  end if;
  v_dur := (p->>'duration_seconds')::int;
  if coalesce(jsonb_typeof(p->'connected_human'), '') <> 'boolean' then perform lp.agent_bad('bad_connected', 'say whether you talked'); end if;
  if coalesce(jsonb_typeof(p->'caller_confirmed_ab'), 'null') not in ('boolean','null')
     or coalesce(jsonb_typeof(p->'zip_in_scope'), 'null') not in ('boolean','null') then
    perform lp.agent_bad('bad_answer', 'yes, no or not asked');
  end if;
  v_class := p->>'call_class';
  v_ref := nullif(p->>'recording_ref', '');
  if not lp.agent_ref_ok(v_ref) then perform lp.agent_bad('bad_ref', 'recording reference: letters, digits and . _ : / - only'); end if;

  if p->>'corrects_id' is not null then
    v_corr := (p->>'corrects_id')::uuid;
    if not exists (select 1 from calls where id = v_corr and lead_id = l.id) then
      perform lp.agent_bad('bad_correction', 'the call being corrected is not this person''s');
    end if;
    if exists (select 1 from calls where corrects_id = v_corr) then
      perform lp.agent_bad('bad_correction', 'that call was already corrected; correct the newest version');
    end if;
  end if;

  if v_line = 'public' then
    -- C-07: triage only. Nothing about plans, so no SOA or disclaimer fields.
    if coalesce(v_class, 'triage') <> 'triage' then
      perform lp.agent_bad('public_is_triage', 'the public line is for triage only; plan talk happens on the recorded line after an SOA');
    end if;
    v_class := 'triage';
    if coalesce(p->>'soa_id', p->>'disclaimer_stated_at_seconds', p->>'benefits_discussed_at_seconds', v_ref) is not null then
      perform lp.agent_bad('public_is_triage', 'SOA, disclaimer and recording belong to recorded-line calls');
    end if;
  else
    if v_class is null or v_class not in ('marketing_sales','enrollment') then
      perform lp.agent_bad('bad_class', 'a recorded-line call is a sales conversation or an enrollment');
    end if;
    if p->>'soa_id' is null then
      perform lp.agent_bad('sales_needs_soa', 'record the Scope of Appointment before logging a recorded-line call');
    end if;
    v_soa := (p->>'soa_id')::uuid;
    if not exists (select 1 from soa_records where id = v_soa and lead_id = l.id) then
      perform lp.agent_bad('soa_other_person', 'that Scope of Appointment is not this person''s');
    end if;
    if p->>'disclaimer_stated_at_seconds' is null then
      perform lp.agent_bad('sales_disclaimer', 'when the disclaimer was read is required');
    end if;
    v_disc := (p->>'disclaimer_stated_at_seconds')::int;
    v_ben := (p->>'benefits_discussed_at_seconds')::int;
    if v_disc < 0 or v_disc > 60 then
      perform lp.agent_bad('sales_disclaimer', 'the disclaimer must be read within the first 60 seconds');
    end if;
    if v_ben is not null and (v_ben < 0 or v_disc >= v_ben) then
      perform lp.agent_bad('sales_disclaimer', 'the disclaimer must be read before any plan benefits are discussed');
    end if;
    if v_disc > v_dur or (v_ben is not null and v_ben > v_dur) then
      perform lp.agent_bad('bad_duration', 'times into the call cannot be after the call ended');
    end if;
  end if;

  insert into calls(lead_id, line, direction, started_at, duration_seconds, connected_human, caller_confirmed_ab,
                    zip_in_scope, recording_ref, recording_location, call_class, disclaimer_stated_at_seconds,
                    benefits_discussed_at_seconds, soa_id, retention_until, corrects_id, entered_by, idempotency_key)
  values (l.id, v_line, p->>'direction', v_start, v_dur, (p->>'connected_human')::boolean,
          (p->>'caller_confirmed_ab')::boolean, (p->>'zip_in_scope')::boolean, v_ref,
          case when v_line = 'sales' then 'sunfire' else 'none' end, v_class, v_disc, v_ben, v_soa,
          (v_start + make_interval(years => lp.agent_years(case when v_line = 'sales' then 'sales_call_recording' else 'contact_log' end)))::date,
          v_corr, 'agent_form', k)
  returning * into c;

  root := lp.call_root(c.id);
  return jsonb_build_object('call_id', c.id, 'replayed', false, 'events',
    coalesce((select jsonb_agg(name order by name) from events where idempotency_key in ('cc:'||root, 'qc:'||root)), '[]'));
end $$;

/*
  Record a Scope of Appointment.
  p: key, lead, method, products_scope[], captured_at, storage_location, sunfire_ref
*/
create or replace function lp.agent_log_soa(p jsonb) returns jsonb
language plpgsql security definer set search_path = lp, public, extensions as $$
declare k text; s lp.soa_records; l lp.leads; v_at timestamptz; v_scope text[]; v_ref text;
begin
  if not lp.is_admin() then raise exception 'not an admin with a TOTP-verified session' using errcode = '42501'; end if;
  k := lp.agent_key(p);
  if exists (select 1 from jsonb_object_keys(p) x
              where x <> all(array['key','lead','method','products_scope','captured_at','storage_location','sunfire_ref'])) then
    perform lp.agent_bad('extra_field', 'unexpected field');
  end if;
  select * into s from soa_records where idempotency_key = k;
  if s.id is not null then
    if s.lead_id is distinct from (p->>'lead')::uuid then perform lp.agent_bad('bad_key', 'form key reused for another person'); end if;
    return jsonb_build_object('soa_id', s.id, 'replayed', true);
  end if;

  select * into l from leads where id = (p->>'lead')::uuid for update;
  if l.id is null then raise exception 'lead not found' using errcode = 'P0002'; end if;
  if l.status = 'redacted' then perform lp.agent_bad('redacted', 'this person''s details were deleted at their request'); end if;
  if coalesce(p->>'method', '') not in ('verbal_recorded','electronic','paper') then
    perform lp.agent_bad('bad_method', 'recorded call, electronic or paper');
  end if;
  if coalesce(jsonb_typeof(p->'products_scope'), '') <> 'array' then perform lp.agent_bad('bad_scope', 'tick at least one type of plan'); end if;
  select coalesce(array_agg(distinct x), '{}') into v_scope from jsonb_array_elements_text(p->'products_scope') x;
  if cardinality(v_scope) = 0 or not (v_scope <@ array['MA','MAPD','PDP','DSNP','CSNP','MEDIGAP','DVH']) then
    perform lp.agent_bad('bad_scope', 'tick at least one type of plan');
  end if;
  v_at := lp.agent_ts(p, 'captured_at');
  if v_at is null then perform lp.agent_bad('bad_time', 'when the SOA was agreed is required'); end if;
  if coalesce(p->>'storage_location', '') not in ('sunfire','fmo_portal','paper_file') then
    perform lp.agent_bad('bad_storage', 'where the SOA is kept: Sunfire, FMO portal or paper file');
  end if;
  if p->>'method' = 'verbal_recorded' and p->>'storage_location' = 'paper_file' then
    perform lp.agent_bad('bad_storage', 'a recorded-call SOA is kept in Sunfire or the FMO portal');
  end if;
  v_ref := nullif(p->>'sunfire_ref', '');
  if not lp.agent_ref_ok(v_ref) then perform lp.agent_bad('bad_ref', 'reference: letters, digits and . _ : / - only'); end if;

  insert into soa_records(lead_id, method, products_scope, captured_at, sunfire_ref, storage_location,
                          retention_until, idempotency_key)
  values (l.id, p->>'method', v_scope, v_at, v_ref, p->>'storage_location',
          (v_at + make_interval(years => lp.agent_years('soa')))::date, k)
  returning * into s;
  return jsonb_build_object('soa_id', s.id, 'replayed', false);
end $$;

/*
  Record an application, or a later status for it (supersedes_id).
  p: key, lead, carrier, product_type, status, application_submitted_at,
     effective_date, sunfire_app_ref, chargeback_flag, supersedes_id
*/
create or replace function lp.agent_log_enrollment(p jsonb) returns jsonb
language plpgsql security definer set search_path = lp, public, extensions as $$
declare k text; e lp.enrollments; l lp.leads; v_type text; v_status text; v_sub timestamptz; v_eff date;
        v_sup uuid; v_ref text; v_carrier text; root uuid;
begin
  if not lp.is_admin() then raise exception 'not an admin with a TOTP-verified session' using errcode = '42501'; end if;
  k := lp.agent_key(p);
  if exists (select 1 from jsonb_object_keys(p) x
              where x <> all(array['key','lead','carrier','product_type','status','application_submitted_at',
                                   'effective_date','sunfire_app_ref','chargeback_flag','supersedes_id'])) then
    perform lp.agent_bad('extra_field', 'unexpected field');
  end if;
  select * into e from enrollments where idempotency_key = k;
  if e.id is not null then
    if e.lead_id is distinct from (p->>'lead')::uuid then perform lp.agent_bad('bad_key', 'form key reused for another person'); end if;
    root := lp.enrollment_root(e.id);
    return jsonb_build_object('enrollment_id', e.id, 'replayed', true, 'events',
      coalesce((select jsonb_agg(name order by name) from events where idempotency_key in ('as:'||root, 'ee:'||root)), '[]'));
  end if;

  select * into l from leads where id = (p->>'lead')::uuid for update;
  if l.id is null then raise exception 'lead not found' using errcode = 'P0002'; end if;
  if l.status = 'redacted' then perform lp.agent_bad('redacted', 'this person''s details were deleted at their request'); end if;

  v_carrier := btrim(coalesce(p->>'carrier', ''));
  if v_carrier !~ '^[A-Za-z][A-Za-z0-9 &.''/-]{1,59}$' then
    perform lp.agent_bad('bad_carrier', 'insurance company name: letters, digits, spaces and & . '' / - only');
  end if;
  v_type := p->>'product_type';
  if coalesce(v_type, '') not in ('MA','MAPD','PDP','DSNP','CSNP','MEDIGAP') then
    perform lp.agent_bad('bad_product', 'pick the type of plan');
  end if;
  v_status := p->>'status';
  if coalesce(v_status, '') not in ('submitted','pending','effective','cancelled','rejected') then
    perform lp.agent_bad('bad_status', 'pick the status');
  end if;
  v_sub := lp.agent_ts(p, 'application_submitted_at');
  if p->>'effective_date' is not null then
    begin v_eff := (p->>'effective_date')::date;
    exception when others then perform lp.agent_bad('bad_time', 'effective date is not a date'); end;
    if v_eff > current_date + 400 or v_eff < current_date - 400 then perform lp.agent_bad('bad_time', 'effective date is out of range'); end if;
  end if;
  if v_status = 'submitted' and v_sub is null then perform lp.agent_bad('bad_time', 'when the application was submitted is required'); end if;
  if v_status = 'effective' and v_eff is null then perform lp.agent_bad('bad_time', 'the effective date is required'); end if;
  if coalesce(jsonb_typeof(p->'chargeback_flag'), 'boolean') <> 'boolean' then perform lp.agent_bad('bad_answer', 'chargeback yes or no'); end if;
  v_ref := nullif(p->>'sunfire_app_ref', '');
  if not lp.agent_ref_ok(v_ref) then perform lp.agent_bad('bad_ref', 'reference: letters, digits and . _ : / - only'); end if;

  if p->>'supersedes_id' is not null then
    v_sup := (p->>'supersedes_id')::uuid;
    if not exists (select 1 from enrollments where id = v_sup and lead_id = l.id) then
      perform lp.agent_bad('bad_update', 'the application being updated is not this person''s');
    end if;
    if exists (select 1 from enrollments where supersedes_id = v_sup) then
      perform lp.agent_bad('bad_update', 'that application was already updated; update the newest version');
    end if;
  end if;

  -- C-08: MA and Part D are sold after a Scope of Appointment that covers them.
  if v_type in ('MA','MAPD','DSNP','CSNP') and not exists (
       select 1 from soa_records where lead_id = l.id and products_scope && array['MA','MAPD','DSNP','CSNP']) then
    perform lp.agent_bad('enrollment_needs_soa', 'record a Scope of Appointment that covers Medicare Advantage first');
  end if;
  if v_type = 'PDP' and not exists (select 1 from soa_records where lead_id = l.id and products_scope && array['PDP']) then
    perform lp.agent_bad('enrollment_needs_soa', 'record a Scope of Appointment that covers Part D first');
  end if;

  insert into enrollments(lead_id, carrier, product_type, status, application_submitted_at, effective_date,
                          chargeback_flag, sunfire_app_ref, retention_until, supersedes_id, idempotency_key)
  values (l.id, v_carrier, v_type, v_status, v_sub, v_eff, coalesce((p->>'chargeback_flag')::boolean, false), v_ref,
          (current_date + make_interval(years => lp.agent_years('enrollment')))::date, v_sup, k)
  returning * into e;
  root := lp.enrollment_root(e.id);
  return jsonb_build_object('enrollment_id', e.id, 'replayed', false, 'events',
    coalesce((select jsonb_agg(name order by name) from events where idempotency_key in ('as:'||root, 'ee:'||root)), '[]'));
end $$;

-- Calls, SOAs, applications and events for one lead (the lead page).
create or replace function lp.agent_lead_records(p_lead uuid) returns jsonb
language plpgsql stable security definer set search_path = lp, public, extensions as $$
begin
  if not lp.is_admin() then raise exception 'not an admin with a TOTP-verified session' using errcode = '42501'; end if;
  return jsonb_build_object(
    'calls', coalesce((select jsonb_agg(jsonb_build_object('id', c.id, 'line', c.line, 'direction', c.direction,
        'started_at', c.started_at, 'duration_seconds', c.duration_seconds, 'connected_human', c.connected_human,
        'caller_confirmed_ab', c.caller_confirmed_ab, 'zip_in_scope', c.zip_in_scope, 'call_class', c.call_class,
        'disclaimer_stated_at_seconds', c.disclaimer_stated_at_seconds, 'soa_id', c.soa_id,
        'corrects_id', c.corrects_id) order by c.started_at desc)
      from calls_current c where c.lead_id = p_lead), '[]'),
    'soas', coalesce((select jsonb_agg(jsonb_build_object('id', s.id, 'method', s.method, 'products_scope', s.products_scope,
        'captured_at', s.captured_at, 'storage_location', s.storage_location) order by s.captured_at desc)
      from soa_records s where s.lead_id = p_lead), '[]'),
    'enrollments', coalesce((select jsonb_agg(jsonb_build_object('id', e.id, 'carrier', e.carrier,
        'product_type', e.product_type, 'status', e.status, 'application_submitted_at', e.application_submitted_at,
        'effective_date', e.effective_date, 'chargeback_flag', e.chargeback_flag, 'supersedes_id', e.supersedes_id)
        order by e.recorded_at desc)
      from enrollments e where e.lead_id = p_lead
       and not exists (select 1 from enrollments x where x.supersedes_id = e.id)), '[]'),
    'events', coalesce((select jsonb_agg(jsonb_build_object('name', v.name, 'at', v.occurred_at) order by v.occurred_at)
      from events v where v.lead_id = p_lead), '[]'));
end $$;

-- ---------------------------------------------------------------------
-- 7. Grants (everything else stays closed)
-- ---------------------------------------------------------------------
revoke execute on all functions in schema lp from public, anon, authenticated, service_role;

grant execute on function lp.is_admin() to authenticated;
grant execute on function lp.approve_consent_text(text, text) to authenticated;
grant execute on function lp.agent_lead(uuid), lp.agent_call_attempt(uuid, text), lp.agent_queue(),
                          lp.agent_suppress(uuid, text, text), lp.agent_auto_ack_status(),
                          lp.approve_auto_ack(text, text), lp.disable_auto_ack(),
                          lp.agent_log_call(jsonb), lp.agent_log_soa(jsonb), lp.agent_log_enrollment(jsonb),
                          lp.agent_lead_records(uuid)
  to authenticated;

grant execute on function lp.intake_lead(jsonb), lp.log_agent_alert(uuid, text, text, text),
                          lp.sync_tpmo_config(jsonb, jsonb, text), lp.tpmo_disclaimer_en(text, boolean),
                          lp.router_due(timestamptz, uuid, text), lp.router_claim(text, uuid),
                          lp.router_record(text, uuid, text, text, text, text), lp.router_expire_claims(timestamptz)
  to service_role;
