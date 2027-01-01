-- =====================================================================
-- Lead pipeline PR-13: Meta Conversions API (server events), behind the
-- dataset category check (spec §4 / §5, assumption A-6).
-- Depends on PR-01..PR-12 migrations. Not applied anywhere (G6): Erekle
-- merges, then applies on a Supabase branch first.
--
-- Policy (spec §4, "Platform rules"):
--   * Before ANY event goes to Meta the agent opens Events Manager →
--     the aegissage.com dataset → Settings → data restrictions, and records
--     what it shows here (category, restriction level, whether the custom
--     event `qualified_call` is accepted). Nothing is sent until that
--     check is on file, is less than 90 days old, is not "blocked", says
--     the event is accepted, and the agent turns sending on.
--   * One event only: the custom event `qualified_call` (spec §4 event
--     table). Its name is honest; renaming lead events so Meta cannot tell
--     what they are is REFUSED (C-09).
--   * Only for leads that arrived from a Meta ad click (fbclid). The only
--     customer information sent is the click id as Meta's `fbc` value.
--     No email, phone, name, ZIP, IP, user agent, and nothing hashed.
--     No custom_data (no line, no channel, no value).
--   * action_source = phone_call: a qualified call happens on the phone.
--   * Test leads: no row is ever sent (their rows are skipped_policy).
--   * Meta refuses events older than 7 days (the whole batch fails), so
--     rows older than 167 hours are dead, never sent.
--
-- What this does
--  1. app_config.measurement.meta_capi gains: events (our name → Meta
--     name), max_age_hours 167, check_version, check_max_age_days 90,
--     dataset_check (null until the agent records one). enabled stays
--     false; only lp.agent_set_meta_capi can turn it on.
--  2. lp.outbox_fbclid(lead): the newest valid fbclid and when it was seen.
--  3. lp.on_event_outbox(): GA4 and Google unchanged; Meta rows are written
--     only while sending is on (no rows at all before the check).
--  4. lp.meta_capi_on() (service role) and outbox_claim('meta_capi'). A
--     send that never reports back is tried again with the same event_id
--     (Meta de-duplicates on event_id + event_name).
--  5. agent_outbox_replay also takes 'meta_capi' while sending is on.
--  6. Agent functions (agent + TOTP, audited): agent_meta_status,
--     agent_meta_record_check, agent_set_meta_capi.
--  7. Grants: every lp function closed again, then the explicit list.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. Config
-- ---------------------------------------------------------------------
update lp.app_config
   set value = jsonb_set(value, '{meta_capi}',
                 jsonb_build_object(
                   'enabled', false,
                   'events', jsonb_build_object('qualified_call', 'qualified_call'),
                   'max_age_hours', 167,
                   'check_version', 'meta-capi-fbc-only-2026-12-31',
                   'check_max_age_days', 90,
                   'dataset_check', coalesce(value->'meta_capi'->'dataset_check', 'null'::jsonb))),
       updated_at = now(), updated_by = 'migration:pr-13'
 where key = 'measurement';

-- ---------------------------------------------------------------------
-- 2. Meta click id
-- ---------------------------------------------------------------------
create or replace function lp.outbox_fbclid(p_lead uuid) returns jsonb
language sql stable security definer set search_path = lp, public as $$
  select jsonb_build_object('fbclid', fbclid,
                            'seen_ms', (extract(epoch from touched_at) * 1000)::bigint)
    from attribution_touches
   where lead_id = p_lead and fbclid ~ '^[A-Za-z0-9_-]+$' and length(fbclid) between 10 and 500
   order by touched_at desc limit 1;
$$;

-- ---------------------------------------------------------------------
-- 3. Outbox rows (GA4 + Google exactly as PR-08; Meta added)
-- ---------------------------------------------------------------------
create or replace function lp.meta_capi_on() returns boolean
language sql stable security definer set search_path = lp, public as $$
  select coalesce((value->'meta_capi'->>'enabled')::boolean, false)
     and value->'meta_capi'->'dataset_check' is not null
     and jsonb_typeof(value->'meta_capi'->'dataset_check') = 'object'
     and value->'meta_capi'->'dataset_check'->>'restriction' <> 'blocked'
     and coalesce((value->'meta_capi'->'dataset_check'->>'qualified_call_accepted')::boolean, false)
     and value->'meta_capi'->'dataset_check'->>'check_version' = value->'meta_capi'->>'check_version'
     and (value->'meta_capi'->'dataset_check'->>'recorded_at')::timestamptz
           > now() - make_interval(days => coalesce((value->'meta_capi'->>'check_max_age_days')::int, 90))
    from app_config where key = 'measurement';
$$;

create or replace function lp.on_event_outbox() returns trigger
language plpgsql security definer set search_path = lp, public as $$
declare cfg jsonb; ga4_name text; meta_name text; g text; f jsonb; on_ boolean;
begin
  select value into cfg from app_config where key = 'measurement';
  if cfg is null then return new; end if;

  -- GA4: allow-listed params only (PR-08, unchanged).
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

  -- Google Ads offline conversion: only with a gclid (PR-08, unchanged).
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

  -- Meta (PR-13): only while sending is on (dataset check on file), only
  -- for a lead from a Meta ad click. Click id + event name + time, nothing else.
  meta_name := cfg->'meta_capi'->'events'->>new.name;
  if meta_name is not null and new.lead_id is not null and lp.meta_capi_on() then
    f := lp.outbox_fbclid(new.lead_id);
    if f is not null then
      insert into event_outbox(event_id, destination, payload, status, last_error)
      values (new.id, 'meta_capi',
              jsonb_build_object('event_name', meta_name, 'fbclid', f->>'fbclid',
                                 'fbclid_seen_ms', (f->>'seen_ms')::bigint,
                                 'occurred_at', new.occurred_at, 'is_test', new.is_test),
              case when new.is_test then 'skipped_policy' else 'pending' end,
              case when new.is_test then 'test lead: row built, never sent' end)
      on conflict (event_id, destination) do nothing;
    end if;
  end if;
  return new;
end $$;

-- ---------------------------------------------------------------------
-- 4. Claim (ga4 / google_offline as PR-12; meta_capi added)
-- ---------------------------------------------------------------------
create or replace function lp.outbox_claim(p_destination text, p_limit integer default 25, p_now timestamptz default now())
returns setof jsonb
language plpgsql security definer set search_path = lp, public as $$
declare cfg jsonb; stale int; maxage interval; why text;
begin
  if p_destination = 'google_offline' then
    if coalesce(lp.offline_mode(), 'csv') <> 'api' then
      raise exception 'only ga4 is sent by the server while google_offline mode is csv' using errcode = '22023';
    end if;
  elsif p_destination = 'meta_capi' then
    if not coalesce(lp.meta_capi_on(), false) then
      raise exception 'meta_capi is off: record the Meta dataset check and turn sending on first (PR-13)' using errcode = '22023';
    end if;
  elsif p_destination is distinct from 'ga4' then
    raise exception 'only ga4, google_offline (api mode) and meta_capi (after the dataset check) are sent by the server'
      using errcode = '22023';
  end if;
  select value into cfg from app_config where key = 'measurement';
  stale := coalesce((cfg->>'in_flight_stale_minutes')::int, 10);

  if p_destination = 'ga4' then
    maxage := make_interval(hours => coalesce((cfg->'ga4'->>'max_age_hours')::int, 72));
    why := 'older than ' || coalesce((cfg->'ga4'->>'max_age_hours')::int, 72) || ' h: GA4 no longer accepts it';
    -- GA4 has no dedupe: a send that never reported back is not resent.
    update event_outbox
       set status = 'dead', dead_at = p_now,
           last_error = 'no result within ' || stale || ' min; not resent (a resend could count it twice)'
     where destination = p_destination and status = 'in_flight'
       and next_attempt_at < p_now - make_interval(mins => stale);
  else
    if p_destination = 'google_offline' then
      maxage := make_interval(days => coalesce((cfg->'google_offline'->>'max_age_days')::int, 90));
      why := 'older than ' || coalesce((cfg->'google_offline'->>'max_age_days')::int, 90) || ' days: Google Ads no longer accepts it';
    else
      maxage := make_interval(hours => coalesce((cfg->'meta_capi'->>'max_age_hours')::int, 167));
      why := 'older than ' || coalesce((cfg->'meta_capi'->>'max_age_hours')::int, 167) || ' h: Meta no longer accepts it';
    end if;
    -- Google keeps one conversion per transaction id (the row id); Meta
    -- keeps one event per event_id + event_name (the row id too). So a
    -- send that never reported back is safe to try again.
    update event_outbox
       set status = case when attempts >= max_attempts then 'dead' else 'failed' end,
           dead_at = case when attempts >= max_attempts then p_now end,
           next_attempt_at = p_now,
           last_error = 'no result within ' || stale || ' min; tried again with the same '
                        || case when p_destination = 'meta_capi' then 'event id' else 'transaction id' end
     where destination = p_destination and status = 'in_flight'
       and next_attempt_at < p_now - make_interval(mins => stale);
  end if;

  update event_outbox o
     set status = 'dead', dead_at = p_now, last_error = why
    from events e
   where e.id = o.event_id and o.destination = p_destination and o.status in ('pending','failed')
     and e.occurred_at < p_now - maxage;

  return query
  with c as (
    select o.id from event_outbox o
     where o.destination = p_destination and o.status in ('pending','failed')
       and o.next_attempt_at <= p_now and o.attempts < o.max_attempts
     order by o.next_attempt_at, o.id
     limit greatest(1, least(coalesce(p_limit, 25), 100))
     for update skip locked)
  update event_outbox o
     set status = 'in_flight', attempts = o.attempts + 1, next_attempt_at = p_now
    from c where o.id = c.id
  returning jsonb_build_object('id', o.id, 'attempt', o.attempts, 'payload', o.payload);
end $$;

-- ---------------------------------------------------------------------
-- 5. Replay knows about Meta
-- ---------------------------------------------------------------------
create or replace function lp.agent_outbox_replay(p_destination text) returns integer
language plpgsql security definer set search_path = lp, public as $$
declare n int; who text;
begin
  if not lp.is_admin() then raise exception 'not an admin with a TOTP-verified session' using errcode = '42501'; end if;
  if p_destination = 'google_offline' then
    if lp.offline_mode() <> 'api' then
      raise exception 'only ga4 rows are resent by the server while google_offline mode is csv' using errcode = '22023';
    end if;
  elsif p_destination = 'meta_capi' then
    if not coalesce(lp.meta_capi_on(), false) then
      raise exception 'only ga4 and google_offline rows are resent by the server while Meta sending is off' using errcode = '22023';
    end if;
  elsif p_destination is distinct from 'ga4' then
    raise exception 'only ga4, google_offline and meta_capi rows are resent by the server' using errcode = '22023';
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
-- 6. Agent functions
-- ---------------------------------------------------------------------
create or replace function lp.agent_meta_status() returns jsonb
language plpgsql stable security definer set search_path = lp, public as $$
declare cfg jsonb;
begin
  if not lp.is_admin() then raise exception 'not an admin with a TOTP-verified session' using errcode = '42501'; end if;
  select value->'meta_capi' into cfg from app_config where key = 'measurement';
  return jsonb_build_object(
    'on', coalesce(lp.meta_capi_on(), false),
    'enabled', coalesce((cfg->>'enabled')::boolean, false),
    'check_version', cfg->>'check_version',
    'check_max_age_days', coalesce((cfg->>'check_max_age_days')::int, 90),
    'max_age_hours', coalesce((cfg->>'max_age_hours')::int, 167),
    'events', coalesce(cfg->'events', '{}'::jsonb),
    'dataset_check', case when jsonb_typeof(cfg->'dataset_check') = 'object' then cfg->'dataset_check' end,
    'check_usable', coalesce(jsonb_typeof(cfg->'dataset_check') = 'object'
                      and cfg->'dataset_check'->>'restriction' <> 'blocked'
                      and coalesce((cfg->'dataset_check'->>'qualified_call_accepted')::boolean, false)
                      and cfg->'dataset_check'->>'check_version' = cfg->>'check_version'
                      and (cfg->'dataset_check'->>'recorded_at')::timestamptz
                            > now() - make_interval(days => coalesce((cfg->>'check_max_age_days')::int, 90)), false),
    'counts', (select coalesce(jsonb_object_agg(status, n), '{}') from
                (select status, count(*) n from event_outbox where destination = 'meta_capi' group by 1) z),
    'last_sent', (select jsonb_build_object('at', delivered_at, 'ref', provider_ref)
                    from event_outbox where destination = 'meta_capi' and status = 'delivered'
                   order by delivered_at desc limit 1),
    'last_error', (select last_error from event_outbox where destination = 'meta_capi'
                     and status in ('failed','dead') order by coalesce(dead_at, next_attempt_at) desc limit 1),
    'last_change', (select jsonb_build_object('at', at, 'action', action, 'detail', detail) from audit_log
                      where action in ('meta_check_recorded','meta_capi_set') order by id desc limit 1));
end $$;

-- What the agent saw in Events Manager. Fixed choices only (no free text).
-- A new check that no longer allows the event turns sending off at once.
create or replace function lp.agent_meta_record_check(p_category text, p_restriction text,
                                                      p_qualified_call_accepted boolean) returns jsonb
language plpgsql security definer set search_path = lp, public as $$
declare cfg jsonb; chk jsonb; who text; was_on boolean; turned_off boolean := false;
begin
  if not lp.is_admin() then raise exception 'not an admin with a TOTP-verified session' using errcode = '42501'; end if;
  if p_category is null or p_category not in ('none_shown','financial_products_services','health_wellness','other') then
    raise exception 'category must be none_shown, financial_products_services, health_wellness or other' using errcode = '22023';
  end if;
  if p_restriction is null or p_restriction not in ('none','limited','blocked') then
    raise exception 'restriction must be none, limited or blocked' using errcode = '22023';
  end if;
  if p_qualified_call_accepted is null then
    raise exception 'say whether the qualified_call event is accepted' using errcode = '22023';
  end if;
  select value into cfg from app_config where key = 'measurement' for update;
  if cfg is null then raise exception 'measurement config missing' using errcode = 'P0002'; end if;
  was_on := coalesce(lp.meta_capi_on(), false);
  select label into who from admins where user_id = auth.uid();
  chk := jsonb_build_object('category', p_category, 'restriction', p_restriction,
                            'qualified_call_accepted', p_qualified_call_accepted,
                            'check_version', cfg->'meta_capi'->>'check_version',
                            'recorded_at', now(), 'by', who);
  if p_restriction = 'blocked' or not p_qualified_call_accepted then
    turned_off := coalesce((cfg->'meta_capi'->>'enabled')::boolean, false);
    cfg := jsonb_set(cfg, '{meta_capi,enabled}', 'false'::jsonb);
  end if;
  update app_config set value = jsonb_set(cfg, '{meta_capi,dataset_check}', chk),
         updated_at = now(), updated_by = 'agent:' || coalesce(who, auth.uid()::text)
   where key = 'measurement';
  insert into audit_log(actor, action, entity, entity_id, detail)
  values ('agent', 'meta_check_recorded', 'app_config', 'measurement',
          chk || jsonb_build_object('was_on', was_on, 'turned_off', turned_off, 'user_id', auth.uid()));
  return chk || jsonb_build_object('turned_off', turned_off);
end $$;

-- Turning on needs a usable check (on file, current version, < 90 days,
-- not blocked, event accepted) and the agent to confirm the version.
create or replace function lp.agent_set_meta_capi(p_on boolean, p_check_version text default null) returns boolean
language plpgsql security definer set search_path = lp, public as $$
declare cfg jsonb; chk jsonb; before boolean; who text;
begin
  if not lp.is_admin() then raise exception 'not an admin with a TOTP-verified session' using errcode = '42501'; end if;
  if p_on is null then raise exception 'on or off' using errcode = '22023'; end if;
  select value into cfg from app_config where key = 'measurement' for update;
  if cfg is null then raise exception 'measurement config missing' using errcode = 'P0002'; end if;
  before := coalesce(lp.meta_capi_on(), false);
  if p_on then
    chk := cfg->'meta_capi'->'dataset_check';
    if chk is null or jsonb_typeof(chk) <> 'object' then
      raise exception 'record the Meta dataset check first (Events Manager → dataset → Settings)' using errcode = '22023';
    end if;
    if chk->>'check_version' is distinct from cfg->'meta_capi'->>'check_version'
       or (chk->>'recorded_at')::timestamptz <= now() - make_interval(days => coalesce((cfg->'meta_capi'->>'check_max_age_days')::int, 90)) then
      raise exception 'the Meta dataset check is out of date: record it again' using errcode = '22023';
    end if;
    if chk->>'restriction' = 'blocked' or not coalesce((chk->>'qualified_call_accepted')::boolean, false) then
      raise exception 'the dataset check says Meta does not accept this event: nothing can be sent' using errcode = '22023';
    end if;
    if p_check_version is distinct from cfg->'meta_capi'->>'check_version' then
      raise exception 'confirm the current note (%) first', cfg->'meta_capi'->>'check_version' using errcode = '22023';
    end if;
  end if;
  if coalesce((cfg->'meta_capi'->>'enabled')::boolean, false) = p_on then return lp.meta_capi_on(); end if;
  select label into who from admins where user_id = auth.uid();
  update app_config set value = jsonb_set(value, '{meta_capi,enabled}', to_jsonb(p_on)),
         updated_at = now(), updated_by = 'agent:' || coalesce(who, auth.uid()::text)
   where key = 'measurement';
  insert into audit_log(actor, action, entity, entity_id, detail)
  values ('agent', 'meta_capi_set', 'app_config', 'measurement',
          jsonb_build_object('from', before, 'to', p_on, 'check_version', p_check_version,
                             'by', who, 'user_id', auth.uid()));
  return p_on;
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
                          lp.agent_lead_records(uuid),
                          lp.agent_measurement(), lp.agent_offline_mark_uploaded(uuid[]), lp.agent_outbox_replay(text),
                          lp.agent_save_asset(jsonb), lp.agent_approve_asset(text, int, text),
                          lp.agent_set_asset_status(text, int, text, text[]), lp.agent_assets(),
                          lp.agent_offline_status(), lp.agent_set_offline_mode(text, text),
                          lp.agent_meta_status(), lp.agent_meta_record_check(text, text, boolean),
                          lp.agent_set_meta_capi(boolean, text)
  to authenticated;

grant execute on function lp.intake_lead(jsonb), lp.log_agent_alert(uuid, text, text, text),
                          lp.sync_tpmo_config(jsonb, jsonb, text), lp.tpmo_disclaimer_en(text, boolean),
                          lp.router_due(timestamptz, uuid, text), lp.router_claim(text, uuid),
                          lp.router_record(text, uuid, text, text, text, text), lp.router_expire_claims(timestamptz),
                          lp.outbox_claim(text, integer, timestamptz), lp.outbox_result(uuid, text, text, timestamptz, text),
                          lp.outbox_dead_alerts(timestamptz), lp.evaluate_rules(timestamptz, boolean),
                          lp.report_claim(timestamptz, boolean), lp.job_claim(text, integer),
                          lp.job_record(text, text, text),
                          lp.acceptance_begin(text, text, text, text), lp.acceptance_check(uuid),
                          lp.acceptance_quiet_hours(uuid), lp.acceptance_suppress(uuid),
                          lp.acceptance_append_only_probe(uuid), lp.acceptance_finish(uuid, jsonb),
                          lp.offline_mode(), lp.meta_capi_on()
  to service_role;
