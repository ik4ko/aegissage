-- =====================================================================
-- Lead pipeline PR-06: router (speed-to-lead), agent call tap, auto-reply gate
-- Depends on PR-01..PR-05 migrations. Not applied anywhere (G6): Erekle
-- merges, then applies on a Supabase branch first.
--
-- What this does
--  0. Privilege fix: Postgres lets PUBLIC execute every new function. PR-03
--     gave `authenticated` USAGE on schema lp, so any signed-in Supabase user
--     (not only the agent) could call lp.redact_lead(), lp.hash_phone() or
--     lp.can_contact(). Every lp function is now closed to public, anon,
--     authenticated and service_role, then opened one by one.
--  1. lp.can_contact(): a touch that was BLOCKED is no longer counted as a
--     call attempt (otherwise a refused tap would use up one of the three).
--     Same rule in v_callback_queue and v_speed_to_lead.
--  2. Staffed hours from app_config.staffed_hours: lp.in_staffed_hours(),
--     lp.next_staffed_start().
--  3. Router (spec §6): lp.router_due() lists what is due for each new lead
--     (agent email, push, repeat push for A leads at +3 min, consented
--     auto-reply email). lp.router_claim() checks can_contact() and claims
--     the send exactly once; lp.router_record() writes the contact_events
--     row with the check result taken immediately before the send.
--     A blocked send is recorded as outcome 'blocked' and never sent.
--  4. Auto-reply (the only message sent to a lead without Erekle, G5) stays
--     OFF until Erekle approves the exact template at /admin/auto-reply.
--     The approval stores the template's sha256; if the wording in code
--     changes, the hashes differ and the router stops sending it.
--  5. Agent functions (signed-in agent with TOTP only): read one lead, tap
--     Call (writes contact_events with the can_contact() result BEFORE the
--     dialer opens), callback queue, stop contact (suppression).
--  6. pg_cron backstop: every minute, POST /api/internal/router if the Vault
--     secrets router_tick_url and router_tick_secret exist. Without them the
--     job does nothing; intake still runs the router at once for each lead.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 0. Close every lp function, then grant explicitly (end of file)
-- ---------------------------------------------------------------------
-- (The revoke itself runs in section 7, after this file's own functions exist.
-- A per-schema ALTER DEFAULT PRIVILEGES cannot take away PUBLIC's global
-- default, so every later migration must end with the same revoke + grants;
-- scripts/lp-db-test/test_router.sql checks that no lp function is open.)

-- ---------------------------------------------------------------------
-- 1. can_contact(): blocked touches are not attempts
-- ---------------------------------------------------------------------
create or replace function lp.can_contact(p_lead uuid, p_channel text, p_purpose text, p_at timestamptz default now())
returns jsonb language plpgsql stable security definer set search_path = lp, public, extensions as $$
declare
  l lp.leads; last_grant timestamptz; last_revoke timestamptz; supp timestamptz;
  local_t time; q jsonb; attempts int; maxa int;
begin
  select * into l from lp.leads where id = p_lead;
  if l.id is null then return jsonb_build_object('allowed',false,'reason','no_lead'); end if;
  if l.status = 'redacted' then return jsonb_build_object('allowed',false,'reason','redacted'); end if;

  -- agent alerts are internal and need no lead consent
  if p_channel = 'push_internal' then return jsonb_build_object('allowed',true,'reason','internal'); end if;

  select max(captured_at) into last_grant from consent_records
   where lead_id = p_lead and kind='grant' and p_channel = any(channels);
  select max(captured_at) into last_revoke from consent_records
   where lead_id = p_lead and kind='revoke' and (p_channel = any(channels));
  if last_grant is null then return jsonb_build_object('allowed',false,'reason','no_consent'); end if;
  if last_revoke is not null and last_revoke >= last_grant then
     return jsonb_build_object('allowed',false,'reason','revoked'); end if;

  select max(created_at) into supp from suppression_list s
   where (s.phone_hash = l.phone_hash or (l.email is not null and s.email_hash = encode(digest(lower(l.email),'sha256'),'hex')))
     and s.channel in (p_channel,'all');
  if supp is not null and supp >= last_grant then
     return jsonb_build_object('allowed',false,'reason','suppressed'); end if;

  -- quiet hours (all in-scope states are America/New_York; out-of-scope blocked)
  if l.state is null or l.state not in ('NJ','NY','PA') then
     return jsonb_build_object('allowed',false,'reason','out_of_geo'); end if;
  select value into q from app_config where key='quiet_hours';
  local_t := (p_at at time zone 'America/New_York')::time;
  if p_channel in ('call','text') and (local_t < (q->>'start')::time or local_t >= (q->>'end')::time) then
     return jsonb_build_object('allowed',false,'reason','quiet_hours','retry_after_local',q->>'start'); end if;

  if p_purpose in ('first_attempt','retry') then
    select (value->>'max')::int into maxa from app_config where key='max_call_attempts';
    select count(*) into attempts from contact_events
     where lead_id = p_lead and channel='call' and direction='outbound' and purpose in ('first_attempt','retry')
       and outcome is distinct from 'blocked';
    if attempts >= maxa then return jsonb_build_object('allowed',false,'reason','max_attempts'); end if;
  end if;

  if l.is_test then return jsonb_build_object('allowed',true,'reason','ok_test','test',true); end if;
  return jsonb_build_object('allowed',true,'reason','ok','consent_at',last_grant);
end $$;
comment on function lp.can_contact is 'Single gate for every outbound touch (C-05, C-11, C-13 G5). Result is stored verbatim in contact_events.consent_check_result. Blocked touches do not count as attempts (PR-06).';

create or replace view lp.v_callback_queue as
  select l.id, l.lead_grade, l.created_at, l.need_category, left(l.zip,3)||'xx' zip3,
         (select count(*) from lp.contact_events ce where ce.lead_id=l.id and ce.channel='call'
            and ce.direction='outbound' and ce.purpose in ('first_attempt','retry')
            and ce.outcome is distinct from 'blocked') as attempts,
         lp.can_contact(l.id,'call','retry') as gate
  from lp.leads l
  where l.status in ('new','contacting') and not l.is_test and l.is_duplicate_of is null and l.fraud_score < 50
  order by l.lead_grade, l.created_at;

create or replace view lp.v_speed_to_lead as
  select l.id, l.created_at, l.lead_grade,
         min(ce.occurred_at) filter (where ce.channel='call' and ce.direction='outbound'
                                       and ce.outcome is distinct from 'blocked') - l.created_at as t_first_attempt,
         min(ce.occurred_at) filter (where ce.purpose='auto_ack' and ce.outcome = 'sent') - l.created_at as t_ack
  from lp.leads l left join lp.contact_events ce on ce.lead_id = l.id
  where not l.is_test group by l.id;

-- ---------------------------------------------------------------------
-- 2. Staffed hours (app_config.staffed_hours; spec §6 "the clock pauses outside them")
-- ---------------------------------------------------------------------
create or replace function lp.staffed_window(p_day date) returns tstzrange
language plpgsql stable security definer set search_path = lp, public as $$
declare s jsonb; tz text; span jsonb;
begin
  select value into s from app_config where key = 'staffed_hours';
  if s is null then return null; end if;
  tz := coalesce(s->>'tz', 'America/New_York');
  if coalesce(s->'holidays', '[]'::jsonb) ? to_char(p_day, 'YYYY-MM-DD') then return null; end if;
  span := s -> lower(to_char(p_day, 'Dy'));          -- 'mon' .. 'sun' (English regardless of locale)
  if span is null or jsonb_typeof(span) <> 'array' or jsonb_array_length(span) <> 2 then return null; end if;
  return tstzrange((p_day + (span->>0)::time) at time zone tz,
                   (p_day + (span->>1)::time) at time zone tz, '[)');
end $$;

create or replace function lp.in_staffed_hours(p_at timestamptz default now()) returns boolean
language plpgsql stable security definer set search_path = lp, public as $$
declare tz text := coalesce((select value->>'tz' from app_config where key = 'staffed_hours'), 'America/New_York');
begin
  return coalesce(lp.staffed_window((p_at at time zone tz)::date) @> p_at, false);
end $$;

-- p_at itself when inside staffed hours, otherwise the next opening (null if none within 21 days).
create or replace function lp.next_staffed_start(p_at timestamptz default now()) returns timestamptz
language plpgsql stable security definer set search_path = lp, public as $$
declare tz text := coalesce((select value->>'tz' from app_config where key = 'staffed_hours'), 'America/New_York');
        d date := (p_at at time zone tz)::date; w tstzrange; i int;
begin
  for i in 0..21 loop
    w := lp.staffed_window(d + i);
    if w is not null and upper(w) > p_at then return greatest(lower(w), p_at); end if;
  end loop;
  return null;
end $$;

-- ---------------------------------------------------------------------
-- 3. Router config, claims, due list
-- ---------------------------------------------------------------------
insert into lp.app_config(key, value, updated_by) values
 ('router', '{"repeat_push_minutes":3,"pre_open_push_minutes":5,"window_hours":24,"claim_stale_seconds":120,"auto_ack_stale_minutes":10}', 'migration:pr-06'),
 ('auto_ack', '{"enabled":false,"template_id":null,"template_sha256":null,"approved_by":null,"approved_at":null}', 'migration:pr-06')
on conflict (key) do nothing;

-- One row per send the router has taken on. Operational, not a record of
-- contact (that is contact_events); it exists so two router runs can never
-- send the same message twice.
create table if not exists lp.router_claims (
  idempotency_key      text primary key,
  lead_id              uuid not null references lp.leads(id),
  action               text not null check (action in ('agent_email','push_1','push_2','auto_ack')),
  claimed_at           timestamptz not null default now(),
  claims               integer not null default 1,
  consent_check_result jsonb not null
);
create index if not exists router_claims_lead_idx on lp.router_claims(lead_id);
alter table lp.router_claims enable row level security;
alter table lp.router_claims force row level security;
drop policy if exists agent_read on lp.router_claims;
create policy agent_read on lp.router_claims for select to authenticated using (lp.is_admin());

-- action → contact_events channel/purpose, and whether a stale claim may be retried.
-- Internal alerts may be retried (a second push is harmless). The auto-reply
-- to a lead is at most once: a stale claim is recorded as failed, never resent.
create or replace function lp.router_action(p_action text, out channel text, out purpose text, out reclaimable boolean)
language plpgsql immutable as $$
begin
  case p_action
    when 'agent_email' then channel := 'push_internal'; purpose := 'agent_alert'; reclaimable := true;
    when 'push_1'      then channel := 'push_internal'; purpose := 'agent_alert'; reclaimable := true;
    when 'push_2'      then channel := 'push_internal'; purpose := 'agent_alert'; reclaimable := true;
    when 'auto_ack'    then channel := 'email';         purpose := 'auto_ack';    reclaimable := false;
    else raise exception 'unknown router action %', p_action using errcode = '22023';
  end case;
end $$;

-- The contact_events idempotency key for each action. 'agent_alert:email:<lead>'
-- is the key PR-04's lp.log_agent_alert() already uses, so the two never double up.
create or replace function lp.router_key(p_action text, p_lead uuid) returns text
language sql immutable as $$
  select case p_action
    when 'agent_email' then 'agent_alert:email:' || p_lead
    when 'push_1'      then 'agent_alert:push:' || p_lead || ':1'
    when 'push_2'      then 'agent_alert:push:' || p_lead || ':2'
    when 'auto_ack'    then 'auto_ack:email:' || p_lead
  end;
$$;

-- True when nothing was recorded for the key and nobody holds a live claim on it.
create or replace function lp.router_key_open(p_action text, p_lead uuid, p_now timestamptz, p_stale interval)
returns boolean language sql stable security definer set search_path = lp, public as $$
  select not exists (select 1 from contact_events where idempotency_key = lp.router_key(p_action, p_lead))
     and not exists (select 1 from router_claims c where c.idempotency_key = lp.router_key(p_action, p_lead)
                       and (not (lp.router_action(p_action)).reclaimable or c.claimed_at > p_now - p_stale));
$$;

/*
  What is due right now. One jsonb per (lead, action):
    {action, lead_id, lead:{...}}
  Leads: created in the last window_hours (24), by /api/intake or a spool
  replay (never the legacy backfill), not redacted.
    agent_email  every lead, at once (Erekle's own inbox, as /api/contact does)
    push_1       at once in staffed hours; otherwise pre_open_push_minutes (5)
                 before the next opening. Test leads at once (acceptance test).
    push_2       A leads only: push_1 sent ≥ repeat_push_minutes (3) ago, no
                 call attempt yet, staffed hours (or a test lead).
    auto_ack     auto_ack approved and its sha256 = p_ack_sha (the template in
                 code), lead gave an email (= ticked the email box, K-06), not a
                 duplicate, fraud score below fraud_weights.qualify_below (R-8).
                 can_contact() still decides at claim time.
  Read-only: claiming happens in lp.router_claim().
*/
create or replace function lp.router_due(p_now timestamptz default now(), p_lead uuid default null,
                                         p_ack_sha text default null)
returns setof jsonb language plpgsql stable security definer set search_path = lp, public, extensions as $$
declare
  cfg   jsonb := coalesce((select value from app_config where key = 'router'), '{}');
  ack   jsonb := coalesce((select value from app_config where key = 'auto_ack'), '{}');
  fw    jsonb := coalesce((select value from app_config where key = 'fraud_weights'), '{}');
  win   interval := make_interval(hours => coalesce((cfg->>'window_hours')::int, 24));
  rep   interval := make_interval(mins  => coalesce((cfg->>'repeat_push_minutes')::int, 3));
  pre   interval := make_interval(mins  => coalesce((cfg->>'pre_open_push_minutes')::int, 5));
  stale interval := make_interval(secs  => coalesce((cfg->>'claim_stale_seconds')::int, 120));
  ack_on boolean := coalesce((ack->>'enabled')::boolean, false) and p_ack_sha is not null
                    and ack->>'template_sha256' = lower(p_ack_sha);
  qual  int := coalesce((fw->>'qualify_below')::int, 50);
  staffed_now boolean := lp.in_staffed_hours(p_now);
  callback_at timestamptz := lp.next_staffed_start(p_now);
  r record; info jsonb; first_push timestamptz;
begin
  for r in
    select l.*,
           (select a.self_reported_source from attribution_touches a where a.lead_id = l.id
             order by a.touched_at desc limit 1) as srs,
           (select c.channels from consent_records c where c.lead_id = l.id and c.kind = 'grant'
             order by c.captured_at desc limit 1) as granted
      from leads l
     where l.created_at > p_now - win and l.created_at <= p_now + interval '5 minutes'
       and l.intake_path in ('web','spool_replay') and l.status <> 'redacted'
       and (p_lead is null or l.id = p_lead)
     order by l.lead_grade nulls last, l.created_at
  loop
    info := jsonb_build_object('lead_id', r.id, 'lead', jsonb_build_object(
      'id', r.id, 'created_at', r.created_at, 'grade', r.lead_grade, 'zip', r.zip, 'state', r.state,
      'need_category', r.need_category, 'part_ab', r.part_ab, 'turning_65', r.turning_65,
      'full_name', r.full_name, 'phone', r.phone_e164, 'email', r.email, 'channels', to_jsonb(coalesce(r.granted, '{}')),
      'language', r.language_pref, 'source_channel', r.source_channel, 'self_reported_source', r.srs,
      'is_test', r.is_test, 'fraud_score', r.fraud_score, 'duplicate_of', r.is_duplicate_of,
      'geo_in_scope', r.geo_in_scope, 'staffed_now', staffed_now, 'callback_at', callback_at));

    if lp.router_key_open('agent_email', r.id, p_now, stale) then
      return next info || '{"action":"agent_email"}';
    end if;

    if lp.router_key_open('push_1', r.id, p_now, stale)
       and (r.is_test or p_now >= coalesce(lp.next_staffed_start(r.created_at), 'infinity'::timestamptz) - pre) then
      return next info || '{"action":"push_1"}';
    end if;

    if r.lead_grade = 'A' and (staffed_now or r.is_test) and lp.router_key_open('push_2', r.id, p_now, stale) then
      select occurred_at into first_push from contact_events
       where idempotency_key = lp.router_key('push_1', r.id) and outcome = 'sent';
      if first_push is not null and first_push <= p_now - rep
         and not exists (select 1 from contact_events where lead_id = r.id and channel = 'call'
                           and direction = 'outbound' and outcome is distinct from 'blocked') then
        return next info || '{"action":"push_2"}';
      end if;
    end if;

    if ack_on and r.email is not null and r.is_duplicate_of is null and r.fraud_score < qual
       and lp.router_key_open('auto_ack', r.id, p_now, stale) then
      return next info || jsonb_build_object('action', 'auto_ack', 'template_id', ack->>'template_id');
    end if;
  end loop;
end $$;
comment on function lp.router_due is 'PR-06 router: what is due now per lead (agent email, push, repeat push, auto-reply). Read-only. Service role only.';

-- Claim one send. Checks can_contact() now; a refusal is recorded at once as
-- outcome 'blocked' and the caller sends nothing.
create or replace function lp.router_claim(p_action text, p_lead uuid)
returns jsonb language plpgsql security definer set search_path = lp, public, extensions as $$
declare
  m record; k text; c lp.router_claims; g jsonb;
  cfg jsonb := coalesce((select value from app_config where key = 'router'), '{}');
  stale interval := make_interval(secs => coalesce((cfg->>'claim_stale_seconds')::int, 120));
  tmpl text;
begin
  select * into m from lp.router_action(p_action);
  k := lp.router_key(p_action, p_lead);
  perform pg_advisory_xact_lock(hashtext('lp.router:' || k));
  if exists (select 1 from contact_events where idempotency_key = k) then
    return jsonb_build_object('claimed', false, 'reason', 'done', 'key', k);
  end if;
  select * into c from router_claims where idempotency_key = k;
  if c.idempotency_key is not null and (not m.reclaimable or c.claimed_at > now() - stale) then
    return jsonb_build_object('claimed', false, 'reason', 'in_flight', 'key', k);
  end if;

  g := lp.can_contact(p_lead, m.channel, m.purpose);
  if c.idempotency_key is null then
    insert into router_claims(idempotency_key, lead_id, action, consent_check_result) values (k, p_lead, p_action, g);
  else
    update router_claims set claimed_at = now(), claims = claims + 1, consent_check_result = g where idempotency_key = k;
  end if;

  if not coalesce((g->>'allowed')::boolean, false) then
    if p_action = 'auto_ack' then
      tmpl := (select value->>'template_id' from app_config where key = 'auto_ack');
    end if;
    insert into contact_events(lead_id, channel, direction, purpose, template_id, consent_check_result,
                               provider, outcome, idempotency_key)
    values (p_lead, m.channel, 'outbound', m.purpose, tmpl, g, 'router', 'blocked', k);
    return jsonb_build_object('claimed', true, 'allowed', false, 'gate', g, 'key', k);
  end if;
  return jsonb_build_object('claimed', true, 'allowed', true, 'gate', g, 'key', k);
end $$;

-- Record what happened after a claimed send. The consent check stored is the
-- one made at claim time, immediately before the send (spec §1 principle 3).
create or replace function lp.router_record(p_action text, p_lead uuid, p_outcome text, p_provider text,
                                            p_provider_message_id text default null, p_template_id text default null)
returns uuid language plpgsql security definer set search_path = lp, public, extensions as $$
declare m record; k text; c lp.router_claims; v_id uuid;
begin
  if p_outcome not in ('sent','failed') then
    raise exception 'router outcome must be sent or failed' using errcode = '22023';
  end if;
  select * into m from lp.router_action(p_action);
  k := lp.router_key(p_action, p_lead);
  select * into c from router_claims where idempotency_key = k;
  if c.idempotency_key is null then
    raise exception 'no router claim for %', k using errcode = 'P0002';
  end if;
  if not coalesce((c.consent_check_result->>'allowed')::boolean, false) then
    raise exception 'claim % was not allowed; nothing may be recorded as sent', k using errcode = 'P0001';
  end if;
  insert into contact_events(lead_id, channel, direction, purpose, template_id, consent_check_result,
                             provider, provider_message_id, outcome, idempotency_key)
  values (p_lead, m.channel, 'outbound', m.purpose, left(p_template_id, 80), c.consent_check_result,
          left(p_provider, 40), left(p_provider_message_id, 200), p_outcome, k)
  on conflict (idempotency_key) do nothing
  returning id into v_id;
  return v_id;
end $$;

-- An auto-reply claim that never reported back (function crashed or timed
-- out) is recorded as failed, so it is visible and never resent.
create or replace function lp.router_expire_claims(p_now timestamptz default now())
returns integer language plpgsql security definer set search_path = lp, public, extensions as $$
declare
  cfg jsonb := coalesce((select value from app_config where key = 'router'), '{}');
  n int;
begin
  insert into contact_events(lead_id, channel, direction, purpose, template_id, consent_check_result,
                             provider, outcome, idempotency_key)
  select c.lead_id, 'email', 'outbound', 'auto_ack',
         (select value->>'template_id' from app_config where key = 'auto_ack'),
         c.consent_check_result || '{"expired_claim":true}', 'router', 'failed', c.idempotency_key
    from router_claims c
   where c.action = 'auto_ack'
     and c.claimed_at < p_now - make_interval(mins => coalesce((cfg->>'auto_ack_stale_minutes')::int, 10))
     and not exists (select 1 from contact_events e where e.idempotency_key = c.idempotency_key)
  on conflict (idempotency_key) do nothing;
  get diagnostics n = row_count;
  return n;
end $$;

-- ---------------------------------------------------------------------
-- 4. Auto-reply approval (G1-style gate for the only unattended message)
-- ---------------------------------------------------------------------
create or replace function lp.agent_auto_ack_status() returns jsonb
language plpgsql stable security definer set search_path = lp, public as $$
begin
  if not lp.is_admin() then raise exception 'not an admin with a TOTP-verified session' using errcode = '42501'; end if;
  return (select value from app_config where key = 'auto_ack');
end $$;

create or replace function lp.approve_auto_ack(p_template_id text, p_sha256 text) returns jsonb
language plpgsql security definer set search_path = lp, public as $$
declare who text; v jsonb;
begin
  if not lp.is_admin() then raise exception 'not an admin with a TOTP-verified session' using errcode = '42501'; end if;
  if coalesce(p_template_id, '') !~ '^[a-z0-9-]{1,60}$' or coalesce(p_sha256, '') !~ '^[0-9a-f]{64}$' then
    raise exception 'bad template id or sha256' using errcode = '22023';
  end if;
  select label into who from admins where user_id = auth.uid();
  v := jsonb_build_object('enabled', true, 'template_id', p_template_id, 'template_sha256', p_sha256,
                          'approved_by', who, 'approved_at', now());
  update app_config set value = v, updated_at = now(), updated_by = 'agent:' || who where key = 'auto_ack';
  insert into audit_log(actor, action, entity, entity_id, detail)
  values ('agent', 'auto_ack_approved', 'app_config', 'auto_ack', v || jsonb_build_object('user_id', auth.uid()));
  return v;
end $$;

create or replace function lp.disable_auto_ack() returns jsonb
language plpgsql security definer set search_path = lp, public as $$
declare who text; v jsonb;
begin
  if not lp.is_admin() then raise exception 'not an admin with a TOTP-verified session' using errcode = '42501'; end if;
  select label into who from admins where user_id = auth.uid();
  update app_config set value = value || '{"enabled":false}', updated_at = now(), updated_by = 'agent:' || who
   where key = 'auto_ack' returning value into v;
  insert into audit_log(actor, action, entity, entity_id, detail)
  values ('agent', 'auto_ack_disabled', 'app_config', 'auto_ack', v || jsonb_build_object('user_id', auth.uid()));
  return v;
end $$;

-- ---------------------------------------------------------------------
-- 5. Agent functions (signed-in agent with TOTP; everything else refused)
-- ---------------------------------------------------------------------
create or replace function lp.agent_call_purpose(p_lead uuid) returns text
language sql stable security definer set search_path = lp, public as $$
  select case when exists (select 1 from contact_events where lead_id = p_lead and channel = 'call'
                             and direction = 'outbound' and purpose in ('first_attempt','retry')
                             and outcome is distinct from 'blocked')
              then 'retry' else 'first_attempt' end;
$$;

create or replace function lp.agent_lead(p_lead uuid) returns jsonb
language plpgsql stable security definer set search_path = lp, public, extensions as $$
declare l lp.leads; purpose text;
begin
  if not lp.is_admin() then raise exception 'not an admin with a TOTP-verified session' using errcode = '42501'; end if;
  select * into l from leads where id = p_lead;
  if l.id is null then return null; end if;
  purpose := lp.agent_call_purpose(p_lead);
  return jsonb_build_object(
    'lead', jsonb_build_object('id', l.id, 'created_at', l.created_at, 'full_name', l.full_name,
       'phone', l.phone_e164, 'email', l.email, 'zip', l.zip, 'state', l.state, 'part_ab', l.part_ab,
       'turning_65', l.turning_65, 'need_category', l.need_category, 'language', l.language_pref,
       'source_channel', l.source_channel, 'grade', l.lead_grade, 'fraud_score', l.fraud_score,
       'fraud_flags', to_jsonb(l.fraud_flags), 'geo_in_scope', l.geo_in_scope, 'duplicate_of', l.is_duplicate_of,
       'is_test', l.is_test, 'status', l.status, 'intake_path', l.intake_path),
    'consent', coalesce((select jsonb_agg(jsonb_build_object('kind', c.kind, 'channels', c.channels,
       'captured_at', c.captured_at, 'source', c.source, 'text_version', c.consent_text_version_id)
       order by c.captured_at) from consent_records c where c.lead_id = p_lead), '[]'),
    'touches', coalesce((select jsonb_agg(jsonb_build_object('at', e.occurred_at, 'channel', e.channel,
       'purpose', e.purpose, 'outcome', e.outcome, 'provider', e.provider,
       'reason', e.consent_check_result->>'reason') order by e.occurred_at) from contact_events e
       where e.lead_id = p_lead), '[]'),
    'attribution', (select jsonb_build_object('utm_source', a.utm_source, 'utm_campaign', a.utm_campaign,
       'utm_content', a.utm_content, 'self_reported_source', a.self_reported_source, 'partner_code', a.partner_code)
       from attribution_touches a where a.lead_id = p_lead order by a.touched_at desc limit 1),
    'call', jsonb_build_object('purpose', purpose, 'gate', lp.can_contact(p_lead, 'call', purpose)));
end $$;

/*
  Step 7: the agent taps Call. The can_contact() result is written to
  contact_events BEFORE the dialer opens, and the phone number is returned only
  when the call is allowed. p_tap_key is a fresh UUID per tap, so a double tap
  or a retried request writes one row.
*/
create or replace function lp.agent_call_attempt(p_lead uuid, p_tap_key text) returns jsonb
language plpgsql security definer set search_path = lp, public, extensions as $$
declare l lp.leads; k text; e lp.contact_events; purpose text; g jsonb; ok boolean;
begin
  if not lp.is_admin() then raise exception 'not an admin with a TOTP-verified session' using errcode = '42501'; end if;
  if coalesce(p_tap_key, '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'tap key must be a UUID' using errcode = '22023';
  end if;
  select * into l from leads where id = p_lead for update;
  if l.id is null then raise exception 'lead not found' using errcode = 'P0002'; end if;
  k := 'call:' || p_tap_key;
  select * into e from contact_events where idempotency_key = k;
  if e.id is not null then
    if e.lead_id <> p_lead then raise exception 'tap key reused for another lead' using errcode = '22023'; end if;
    ok := e.outcome is distinct from 'blocked';
    return jsonb_build_object('allowed', ok, 'reason', e.consent_check_result->>'reason', 'purpose', e.purpose,
                              'phone', case when ok then l.phone_e164 end, 'replayed', true);
  end if;

  purpose := lp.agent_call_purpose(p_lead);
  g := lp.can_contact(p_lead, 'call', purpose);
  ok := coalesce((g->>'allowed')::boolean, false) and l.phone_e164 is not null;
  if coalesce((g->>'allowed')::boolean, false) and l.phone_e164 is null then
    g := g || '{"allowed":false,"reason":"no_phone"}';
  end if;
  insert into contact_events(lead_id, channel, direction, purpose, consent_check_result, provider, outcome, idempotency_key)
  values (p_lead, 'call', 'outbound', purpose, g, 'agent_phone', case when ok then null else 'blocked' end, k);
  if ok and l.status = 'new' then
    update leads set status = 'contacting' where id = p_lead;
  end if;
  return jsonb_build_object('allowed', ok, 'reason', g->>'reason', 'purpose', purpose,
                            'phone', case when ok then l.phone_e164 end, 'replayed', false);
end $$;

-- Callback queue for the agent (A before B before C, then oldest). Test leads
-- are included and marked, so the acceptance test can be run from the phone.
create or replace function lp.agent_queue() returns setof jsonb
language plpgsql stable security definer set search_path = lp, public, extensions as $$
begin
  if not lp.is_admin() then raise exception 'not an admin with a TOTP-verified session' using errcode = '42501'; end if;
  return query
    select jsonb_build_object('id', l.id, 'grade', l.lead_grade, 'created_at', l.created_at,
             'need_category', l.need_category, 'zip3', left(l.zip, 3) || 'xx', 'first_name', split_part(coalesce(l.full_name, ''), ' ', 1),
             'is_test', l.is_test, 'status', l.status,
             'attempts', (select count(*) from contact_events ce where ce.lead_id = l.id and ce.channel = 'call'
                            and ce.direction = 'outbound' and ce.purpose in ('first_attempt','retry')
                            and ce.outcome is distinct from 'blocked'),
             'gate', lp.can_contact(l.id, 'call', lp.agent_call_purpose(l.id)))
      from leads l
     where l.status in ('new','contacting') and l.created_at > now() - interval '14 days'
       and l.is_duplicate_of is null and l.fraud_score < 50 and l.intake_path in ('web','spool_replay')
     order by l.lead_grade nulls last, l.created_at;
end $$;

-- Stop contact (a verbal "stop", an email reply "stop", a wrong number).
-- Suppression is append-only and survives deletion; can_contact() honors it
-- until a newer consent grant exists.
create or replace function lp.agent_suppress(p_lead uuid, p_channel text, p_reason text) returns jsonb
language plpgsql security definer set search_path = lp, public, extensions as $$
declare l lp.leads; ehash text; v_id bigint;
begin
  if not lp.is_admin() then raise exception 'not an admin with a TOTP-verified session' using errcode = '42501'; end if;
  if p_channel not in ('call','text','email','all') or p_reason not in ('verbal_request','unsubscribe','wrong_number') then
    raise exception 'bad channel or reason' using errcode = '22023';
  end if;
  select * into l from leads where id = p_lead;
  if l.id is null then raise exception 'lead not found' using errcode = 'P0002'; end if;
  ehash := case when l.email is not null then encode(digest(lower(l.email), 'sha256'), 'hex') end;
  if l.phone_hash is null and ehash is null then
    raise exception 'lead has no phone or email to suppress' using errcode = 'P0001';
  end if;
  insert into suppression_list(phone_hash, email_hash, channel, reason, source_ref)
  values (l.phone_hash, ehash, p_channel, p_reason, 'agent:lead:' || p_lead)
  returning id into v_id;
  insert into audit_log(actor, action, entity, entity_id, detail)
  values ('agent', 'suppress', 'lead', p_lead::text,
          jsonb_build_object('channel', p_channel, 'reason', p_reason, 'suppression_id', v_id, 'user_id', auth.uid()));
  return jsonb_build_object('suppression_id', v_id, 'channel', p_channel, 'reason', p_reason);
end $$;

-- ---------------------------------------------------------------------
-- 6. pg_cron backstop (repeat push at +3 min, the 08:55 push, retries)
-- ---------------------------------------------------------------------
-- Reads two Vault secrets at run time. If either is missing it does nothing,
-- so scheduling it is safe before setup. Never granted to any API role.
create or replace function lp.router_tick_http() returns void
language plpgsql security definer set search_path = lp, public, vault, extensions as $$
declare u text; s text;
begin
  select decrypted_secret into u from vault.decrypted_secrets where name = 'router_tick_url';
  select decrypted_secret into s from vault.decrypted_secrets where name = 'router_tick_secret';
  if u is null or s is null or u !~ '^https://' then return; end if;
  perform net.http_post(url := u, body := '{}'::jsonb,
                        headers := jsonb_build_object('Authorization', 'Bearer ' || s, 'Content-Type', 'application/json'),
                        timeout_milliseconds := 20000);
end $$;

do $$ begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule(jobid) from cron.job where jobname = 'lp-router-tick';
    perform cron.schedule('lp-router-tick', '* * * * *', 'select lp.router_tick_http()');
  else
    raise notice 'pg_cron not installed: lp-router-tick not scheduled';
  end if;
end $$;

-- ---------------------------------------------------------------------
-- 7. Grants (everything else stays closed)
-- ---------------------------------------------------------------------
revoke execute on all functions in schema lp from public, anon, authenticated, service_role;

-- RLS policies call lp.is_admin() as the signed-in user.
grant execute on function lp.is_admin() to authenticated;
grant execute on function lp.approve_consent_text(text, text) to authenticated;
grant execute on function lp.agent_lead(uuid), lp.agent_call_attempt(uuid, text), lp.agent_queue(),
                          lp.agent_suppress(uuid, text, text), lp.agent_auto_ack_status(),
                          lp.approve_auto_ack(text, text), lp.disable_auto_ack()
  to authenticated;

grant execute on function lp.intake_lead(jsonb), lp.log_agent_alert(uuid, text, text, text),
                          lp.sync_tpmo_config(jsonb, jsonb, text), lp.tpmo_disclaimer_en(text, boolean),
                          lp.router_due(timestamptz, uuid, text), lp.router_claim(text, uuid),
                          lp.router_record(text, uuid, text, text, text, text), lp.router_expire_claims(timestamptz)
  to service_role;
