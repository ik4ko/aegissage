-- =====================================================================
-- Lead pipeline PR-12: Google Ads offline conversions sent by the server
-- (Data Manager API), replacing the hand CSV upload once Erekle turns it on.
-- Depends on PR-01..PR-11 migrations. Not applied anywhere (G6): Erekle
-- merges, then applies on a Supabase branch first.
--
-- Policy check (A-7, done Dec 30 2026, see docs/lead-machine/README.md):
--   * Google's customer data policies list "health or medical information"
--     as a sensitive category that cannot be used for enhanced conversions.
--     Health is also a sensitive interest category in personalized ads:
--     Customer Match is not supported there.
--   * So the upload stays GCLID ONLY: click id, conversion action, time,
--     value 0, USD, and our own row id as the transaction id. No email, no
--     phone, no hashed identifiers, no consent claim, no Customer Match.
--   * Google requires every NEW offline conversion integration to use the
--     Data Manager API since June 15 2026 (the Google Ads API upload is for
--     existing allow-listed integrations only). That is what lib/lp uses.
--
-- What this does
--  1. app_config.measurement.google_offline gains:
--       mode            'csv' (default: hand upload, PR-08) | 'api'
--       max_age_days    90 (Google refuses conversions for older clicks)
--       policy_version  the policy check the agent must confirm to turn
--                       'api' on
--  2. lp.offline_mode() (service role): which way rows leave.
--  3. outbox_claim('google_offline') works only in 'api' mode. A send that
--     never reports back is tried again (not dead, unlike GA4): Google
--     de-duplicates on the transaction id, which is the outbox row id.
--  4. outbox_result gains p_ref: Google's requestId is stored on the row
--     (provider_ref), so a send can be traced in Google's request status.
--  5. agent_offline_mark_uploaded refuses in 'api' mode (no double upload);
--     agent_outbox_replay also takes 'google_offline' in 'api' mode.
--  6. Agent functions (agent + TOTP, audited): agent_offline_status,
--     agent_set_offline_mode(mode, policy_version).
--  7. Grants: every lp function closed again, then the explicit list.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. Config
-- ---------------------------------------------------------------------
update lp.app_config
   set value = jsonb_set(value, '{google_offline}',
                 coalesce(value->'google_offline', '{}'::jsonb)
                 || jsonb_build_object('mode', coalesce(value->'google_offline'->>'mode', 'csv'),
                                       'max_age_days', 90,
                                       'policy_version', 'google-ads-gclid-only-2026-12-30')),
       updated_at = now(), updated_by = 'migration:pr-12'
 where key = 'measurement';

alter table lp.event_outbox add column if not exists provider_ref text
  check (provider_ref is null or provider_ref ~ '^[A-Za-z0-9_.:-]{1,120}$');

-- ---------------------------------------------------------------------
-- 2. Mode
-- ---------------------------------------------------------------------
create or replace function lp.offline_mode() returns text
language sql stable security definer set search_path = lp, public as $$
  select case when value->'google_offline'->>'mode' = 'api'
               and coalesce((value->'google_offline'->>'enabled')::boolean, false)
              then 'api' else 'csv' end
    from app_config where key = 'measurement';
$$;

-- ---------------------------------------------------------------------
-- 3. Claim
-- ---------------------------------------------------------------------
create or replace function lp.outbox_claim(p_destination text, p_limit integer default 25, p_now timestamptz default now())
returns setof jsonb
language plpgsql security definer set search_path = lp, public as $$
declare cfg jsonb; stale int; maxage interval; why text;
begin
  if p_destination = 'google_offline' then
    if coalesce(lp.offline_mode(), 'csv') <> 'api' then
      raise exception 'only ga4 is sent by the server while google_offline mode is csv (meta_capi is PR-13)' using errcode = '22023';
    end if;
  elsif p_destination is distinct from 'ga4' then
    raise exception 'only ga4 and google_offline (api mode) are sent by the server (meta_capi is PR-13)' using errcode = '22023';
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
    maxage := make_interval(days => coalesce((cfg->'google_offline'->>'max_age_days')::int, 90));
    why := 'older than ' || coalesce((cfg->'google_offline'->>'max_age_days')::int, 90) || ' days: Google Ads no longer accepts it';
    -- Google keeps one conversion per transaction id (the row id), so a
    -- send that never reported back is safe to try again.
    update event_outbox
       set status = case when attempts >= max_attempts then 'dead' else 'failed' end,
           dead_at = case when attempts >= max_attempts then p_now end,
           next_attempt_at = p_now,
           last_error = 'no result within ' || stale || ' min; tried again with the same transaction id'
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
-- 4. Result (+ provider reference)
-- ---------------------------------------------------------------------
drop function if exists lp.outbox_result(uuid, text, text, timestamptz);
-- p_outcome: delivered | retry (5xx, network, auth) | invalid (4xx, validation)
create or replace function lp.outbox_result(p_id uuid, p_outcome text, p_error text default null,
                                            p_now timestamptz default now(), p_ref text default null)
returns text
language plpgsql security definer set search_path = lp, public as $$
declare r lp.event_outbox; mins int;
        err text := left(regexp_replace(coalesce(p_error, ''), '[^A-Za-z0-9 :._/()-]', '', 'g'), 300);
        ref text := case when p_ref ~ '^[A-Za-z0-9_.:-]{1,120}$' then p_ref end;
begin
  if p_outcome not in ('delivered','retry','invalid') then
    raise exception 'outbox outcome must be delivered, retry or invalid' using errcode = '22023';
  end if;
  select * into r from event_outbox where id = p_id for update;
  if not found or r.status <> 'in_flight' then return 'ignored'; end if;
  if p_outcome = 'delivered' then
    update event_outbox set status = 'delivered', delivered_at = p_now, last_error = null,
           provider_ref = coalesce(ref, provider_ref)
     where id = p_id;
    return 'delivered';
  end if;
  if p_outcome = 'invalid' or r.attempts >= r.max_attempts then
    update event_outbox set status = 'dead', dead_at = p_now, last_error = nullif(err, ''),
           provider_ref = coalesce(ref, provider_ref)
     where id = p_id;
    return 'dead';
  end if;
  select coalesce((value->'backoff_minutes'->>(r.attempts - 1))::int, 128) into mins
    from app_config where key = 'measurement';
  update event_outbox set status = 'failed', next_attempt_at = p_now + make_interval(mins => coalesce(mins, 128)),
         last_error = nullif(err, '')
   where id = p_id;
  return 'failed';
end $$;

-- ---------------------------------------------------------------------
-- 5. CSV confirm + replay know about the mode
-- ---------------------------------------------------------------------
create or replace function lp.agent_offline_mark_uploaded(p_ids uuid[]) returns integer
language plpgsql security definer set search_path = lp, public as $$
declare n int; who text;
begin
  if not lp.is_admin() then raise exception 'not an admin with a TOTP-verified session' using errcode = '42501'; end if;
  if lp.offline_mode() = 'api' then
    raise exception 'the server uploads these rows now (automatic upload is on); switch back to the file first'
      using errcode = '22023';
  end if;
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

create or replace function lp.agent_outbox_replay(p_destination text) returns integer
language plpgsql security definer set search_path = lp, public as $$
declare n int; who text;
begin
  if not lp.is_admin() then raise exception 'not an admin with a TOTP-verified session' using errcode = '42501'; end if;
  if p_destination = 'google_offline' then
    if lp.offline_mode() <> 'api' then
      raise exception 'only ga4 rows are resent by the server while google_offline mode is csv' using errcode = '22023';
    end if;
  elsif p_destination is distinct from 'ga4' then
    raise exception 'only ga4 and google_offline rows are resent by the server' using errcode = '22023';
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
create or replace function lp.agent_offline_status() returns jsonb
language plpgsql stable security definer set search_path = lp, public as $$
declare cfg jsonb;
begin
  if not lp.is_admin() then raise exception 'not an admin with a TOTP-verified session' using errcode = '42501'; end if;
  select value->'google_offline' into cfg from app_config where key = 'measurement';
  return jsonb_build_object(
    'mode', lp.offline_mode(),
    'enabled', coalesce((cfg->>'enabled')::boolean, false),
    'policy_version', cfg->>'policy_version',
    'max_age_days', coalesce((cfg->>'max_age_days')::int, 90),
    'counts', (select coalesce(jsonb_object_agg(status, n), '{}') from
                (select status, count(*) n from event_outbox where destination = 'google_offline' group by 1) z),
    'last_sent', (select jsonb_build_object('at', delivered_at, 'ref', provider_ref)
                    from event_outbox where destination = 'google_offline' and status = 'delivered'
                     and provider_ref is not null order by delivered_at desc limit 1),
    'last_error', (select last_error from event_outbox where destination = 'google_offline'
                     and status in ('failed','dead') order by coalesce(dead_at, next_attempt_at) desc limit 1),
    'last_change', (select jsonb_build_object('at', at, 'detail', detail) from audit_log
                      where action = 'offline_mode_set' order by id desc limit 1));
end $$;

-- 'api' needs the agent to confirm the current policy check by its exact
-- version string (shown on /admin/conversions with the policy summary).
create or replace function lp.agent_set_offline_mode(p_mode text, p_policy_version text default null) returns text
language plpgsql security definer set search_path = lp, public as $$
declare cfg jsonb; before text; who text;
begin
  if not lp.is_admin() then raise exception 'not an admin with a TOTP-verified session' using errcode = '42501'; end if;
  if p_mode not in ('csv','api') then raise exception 'mode must be csv or api' using errcode = '22023'; end if;
  select value into cfg from app_config where key = 'measurement' for update;
  if cfg is null then raise exception 'measurement config missing' using errcode = 'P0002'; end if;
  if p_mode = 'api' then
    if not coalesce((cfg->'google_offline'->>'enabled')::boolean, false) then
      raise exception 'Google Ads conversions are switched off in app_config.measurement' using errcode = '22023';
    end if;
    if p_policy_version is distinct from cfg->'google_offline'->>'policy_version' then
      raise exception 'confirm the current policy check (%) first', cfg->'google_offline'->>'policy_version'
        using errcode = '22023';
    end if;
  end if;
  before := lp.offline_mode();
  if before = p_mode then return p_mode; end if;
  select label into who from admins where user_id = auth.uid();
  update app_config set value = jsonb_set(value, '{google_offline,mode}', to_jsonb(p_mode)),
         updated_at = now(), updated_by = 'agent:' || coalesce(who, auth.uid()::text)
   where key = 'measurement';
  insert into audit_log(actor, action, entity, entity_id, detail)
  values ('agent', 'offline_mode_set', 'app_config', 'measurement',
          jsonb_build_object('from', before, 'to', p_mode, 'policy_version', p_policy_version,
                             'by', who, 'user_id', auth.uid()));
  return p_mode;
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
                          lp.agent_offline_status(), lp.agent_set_offline_mode(text, text)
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
                          lp.offline_mode()
  to service_role;
