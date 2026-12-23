-- =====================================================================
-- Lead pipeline PR-04: intake (one transaction per form submission)
-- Depends on 20261221000000_lead_pipeline_v1.sql (PR-01) and
-- 20261222000000_lp_consent_v1_backfill.sql (PR-03).
-- Apply on a Supabase BRANCH first. Production apply = G6 (Erekle merges).
--
-- What this does
--  1. lp.leads gets intake_key (the form's Idempotency-Key, UNIQUE) and
--     intake_path ('web' | 'spool_replay' | 'legacy_backfill'), so a retry or
--     a spool replay can never create a second lead (spec §1 principle 2, R-4).
--  2. lp.intake_lead(p jsonb): called only by /api/intake (service role) and
--     the spool replay script. In ONE transaction it
--       - returns the existing result if intake_key was seen before
--       - hashes the phone with the Vault pepper (refuses if the pepper is missing)
--       - geo: state from ZIP; in scope = organic list, or paid list for paid traffic
--       - dedupe: same phone_hash + ZIP within 30 days → is_duplicate_of
--       - fraud: app flags + velocity (same /24 or /48 in the last 10 minutes)
--       - inserts the lead, the consent grant (hash-checked against an APPROVED
--         text by the PR-01 trigger), the attribution touch, and the
--         lead_submitted (+ lead_qualified) events
--  Nothing here sends anything. The router (PR-06) reads the new lead.
-- =====================================================================

alter table lp.leads add column if not exists intake_key text;
alter table lp.leads add column if not exists intake_path text not null default 'web';
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'leads_intake_key_key') then
    alter table lp.leads add constraint leads_intake_key_key unique (intake_key);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'leads_intake_path_check') then
    alter table lp.leads add constraint leads_intake_path_check
      check (intake_path in ('web','spool_replay','legacy_backfill'));
  end if;
end $$;
-- Rows created by the PR-03 backfill are marked as such.
update lp.leads set intake_path = 'legacy_backfill'
 where legacy_contact_id is not null and intake_path = 'web';
comment on column lp.leads.intake_key is 'Idempotency-Key of the form submission (client UUID). Same key = same lead, always.';
comment on column lp.leads.intake_path is 'web = /api/intake; spool_replay = written from the encrypted Blob spool after a database outage (R-4).';

-- Points per fraud flag. Kept here so the score is computed in one place.
insert into lp.app_config(key, value, updated_by) values
 ('fraud_weights', '{"too_fast":40,"velocity":50,"ip_non_us":30,"ip_state_mismatch":15,"no_ip":20,"qualify_below":50}', 'migration:pr-04')
on conflict (key) do nothing;

create or replace function lp.intake_lead(p jsonb)
returns jsonb language plpgsql security definer set search_path = lp, public, extensions as $$
declare
  v_key       text := nullif(trim(p->>'intake_key'), '');
  v_path      text := coalesce(p->>'intake_path', 'web');
  v_now       timestamptz := now();
  v_captured  timestamptz;
  v_phone     text;
  v_hash      text;
  v_email     text;
  v_zip       text := p->>'zip';
  v_state     text;
  v_paid      boolean := coalesce((p->>'paid')::boolean, false);
  v_scope     jsonb;
  v_in_scope  boolean;
  v_channels  text[];
  v_flags     text[];
  v_weights   jsonb;
  v_score     int := 0;
  v_ip        inet;
  v_net       cidr;
  v_recent    int;
  v_dup       uuid;
  v_lead      uuid;
  v_existing  lp.leads;
  v_attr      jsonb := coalesce(p->'attribution', '{}'::jsonb);
  v_props     jsonb;
  v_qualified boolean;
  v_test      boolean := coalesce((p->>'is_test')::boolean, false);
  f           text;
begin
  if v_key is null or length(v_key) > 100 then
    raise exception 'intake_key required' using errcode = '22023';
  end if;
  if v_path not in ('web','spool_replay') then
    raise exception 'bad intake_path %', v_path using errcode = '22023';
  end if;

  -- Same key twice (double tap, network retry, spool replay): same answer, no new rows.
  perform pg_advisory_xact_lock(hashtext('lp.intake:' || v_key));
  select * into v_existing from leads where intake_key = v_key;
  if v_existing.id is not null then
    return jsonb_build_object('lead_id', v_existing.id, 'replayed', true,
      'grade', v_existing.lead_grade, 'state', v_existing.state,
      'geo_in_scope', v_existing.geo_in_scope, 'duplicate_of', v_existing.is_duplicate_of,
      'fraud_score', v_existing.fraud_score,
      'qualified', exists (select 1 from events where lead_id = v_existing.id and name = 'lead_qualified'));
  end if;

  -- Only a spool replay may carry the original submission time; a live form is "now".
  v_captured := case when v_path = 'spool_replay' and p ? 'captured_at'
                     then (p->>'captured_at')::timestamptz else v_now end;
  if v_captured > v_now + interval '5 minutes' then
    raise exception 'captured_at is in the future' using errcode = '22023';
  end if;

  -- Channels: only boxes that were ticked; at least one.
  select coalesce(array_agg(distinct c order by c), '{}') into v_channels
    from jsonb_array_elements_text(coalesce(p->'consent'->'channels', '[]'::jsonb)) c;
  if cardinality(v_channels) = 0 then
    raise exception 'no consent channel ticked' using errcode = '22023';
  end if;

  v_phone := lp.normalize_us_phone(p->>'phone');
  if nullif(p->>'phone', '') is not null and v_phone is null then
    raise exception 'phone is not a valid US number' using errcode = '22023';
  end if;
  if ('call' = any(v_channels) or 'text' = any(v_channels)) and v_phone is null then
    raise exception 'call/text consent needs a phone number' using errcode = '22023';
  end if;
  -- Test leads only on fictional numbers (NXX-555-0100..0199), and every such
  -- number is a test, so a real lead can never be hidden from the reports.
  if v_phone ~ '^\+1[2-9][0-9]{2}55501[0-9]{2}$' then
    v_test := true;
  elsif v_test then
    raise exception 'is_test needs a fictional 555-01xx phone number' using errcode = '22023';
  end if;
  v_email := nullif(lower(trim(p->>'email')), '');
  -- K-06: email is kept only when the email box was ticked.
  if v_email is not null and not ('email' = any(v_channels)) then
    raise exception 'email given without email consent' using errcode = '22023';
  end if;
  if 'email' = any(v_channels) and v_email is null then
    raise exception 'email consent needs an email address' using errcode = '22023';
  end if;

  if v_phone is not null then
    v_hash := lp.hash_phone(v_phone);
    if v_hash is null then
      raise exception 'phone_pepper is missing from Vault; cannot hash the phone' using errcode = '55000';
    end if;
  end if;

  -- Geo (C-06 data only: ZIP → state).
  if coalesce(v_zip, '') !~ '^[0-9]{5}$' then
    raise exception 'zip must be 5 digits' using errcode = '22023';
  end if;
  v_state := lp.state_from_zip(v_zip);
  select value into v_scope from app_config where key = 'geo_scope';
  v_in_scope := v_state = any(array(select jsonb_array_elements_text(
                  v_scope -> case when v_paid then 'paid' else 'organic' end)));

  -- Fraud: flags from the app (timing, IP country/region) + velocity from here.
  select coalesce(array_agg(distinct x), '{}') into v_flags
    from jsonb_array_elements_text(coalesce(p->'fraud_flags', '[]'::jsonb)) x
   where x in ('too_fast','ip_non_us','ip_state_mismatch','no_ip');
  begin
    v_ip := nullif(p->'consent'->>'ip', '')::inet;
  exception when others then
    v_ip := null;
  end;
  if v_ip is null and not ('no_ip' = any(v_flags)) then
    v_flags := array_append(v_flags, 'no_ip');
  end if;
  -- Synthetic test leads (fictional 555-01xx numbers only) are not counted.
  if v_ip is not null and v_path = 'web' and not v_test then
    v_net := network(set_masklen(v_ip, case when family(v_ip) = 4 then 24 else 48 end));
    select count(*) into v_recent from consent_records c join leads l on l.id = c.lead_id
     where c.ip_address <<= v_net and c.captured_at > v_now - interval '10 minutes' and not l.is_test;
    if v_recent >= 3 then v_flags := array_append(v_flags, 'velocity'); end if;
  end if;
  select value into v_weights from app_config where key = 'fraud_weights';
  foreach f in array v_flags loop
    v_score := v_score + coalesce((v_weights->>f)::int, 0);
  end loop;
  v_score := least(v_score, 100);

  -- Dedupe: same phone + ZIP within 30 days points at the first lead.
  if v_hash is not null then
    select id into v_dup from leads
     where phone_hash = v_hash and zip = v_zip and is_duplicate_of is null
       and created_at > v_captured - interval '30 days'
       and is_test = v_test
     order by created_at limit 1;
  end if;

  insert into leads (created_at, intake_key, intake_path, full_name, phone_e164, phone_hash, email, zip, state,
                     part_ab, turning_65, need_category, language_pref, source_channel, lead_grade,
                     fraud_score, fraud_flags, geo_in_scope, is_duplicate_of, is_test)
  values (v_captured, v_key, v_path, nullif(trim(p->>'full_name'), ''), v_phone, v_hash, v_email, v_zip, v_state,
          p->>'part_ab', (p->>'turning_65')::boolean, p->>'need_category', coalesce(p->>'language_pref', 'en'),
          coalesce(nullif(p->>'source_channel', ''), 'organic'), p->>'lead_grade',
          v_score, v_flags, v_in_scope, v_dup, v_test)
  returning id into v_lead;

  -- Consent grant. lp.consent_hash_check refuses it unless the text version is
  -- approved (G2) and the rendered hash matches.
  insert into consent_records (lead_id, kind, channels, consent_text_version_id, rendered_text_sha256,
                               source, captured_at, ip_address, user_agent, page_url,
                               checkbox_default_unchecked, idempotency_key)
  values (v_lead, 'grant', v_channels, p->'consent'->>'text_version_id', p->'consent'->>'rendered_sha256',
          coalesce(p->'consent'->>'source', 'web_form'), v_captured,
          coalesce(v_ip, '0.0.0.0'::inet), left(coalesce(p->'consent'->>'user_agent', 'unknown'), 500),
          left(p->'consent'->>'page_url', 500),
          (p->'consent'->>'checkbox_default_unchecked')::boolean, 'consent:' || v_key);

  insert into attribution_touches (lead_id, touched_at, utm_source, utm_medium, utm_campaign, utm_content, utm_term,
                                   gclid, gbraid, wbraid, fbclid, ttclid, landing_url, referrer_host,
                                   is_first_touch, is_last_touch, self_reported_source, partner_code)
  values (v_lead, coalesce((v_attr->>'touched_at')::timestamptz, v_captured),
          left(v_attr->>'utm_source', 100), left(v_attr->>'utm_medium', 100), left(v_attr->>'utm_campaign', 150),
          left(v_attr->>'utm_content', 150), left(v_attr->>'utm_term', 150),
          left(v_attr->>'gclid', 200), left(v_attr->>'gbraid', 200), left(v_attr->>'wbraid', 200),
          left(v_attr->>'fbclid', 300), left(v_attr->>'ttclid', 200),
          left(coalesce(nullif(v_attr->>'landing_url', ''), p->'consent'->>'page_url'), 500),
          left(v_attr->>'referrer_host', 200), true, true,
          v_attr->>'self_reported_source', left(v_attr->>'partner_code', 60));

  -- Events (spec §4 allow-list only: no name, phone, email, ZIP5, part_ab, need, ip, ua).
  v_props := jsonb_strip_nulls(jsonb_build_object(
    'state', v_state, 'zip3', left(v_zip, 3), 'grade', p->>'lead_grade',
    'source_channel', coalesce(nullif(p->>'source_channel', ''), 'organic'),
    'utm_campaign', left(v_attr->>'utm_campaign', 150), 'utm_content', left(v_attr->>'utm_content', 150),
    'language', coalesce(p->>'language_pref', 'en'), 'turning_65', (p->>'turning_65')::boolean));
  insert into events (name, lead_id, occurred_at, props, is_test, idempotency_key)
  values ('lead_submitted', v_lead, v_captured, v_props, v_test, 'ls:' || v_key);

  -- lead_qualified rule lq-v1: has A+B, in geo scope, not a duplicate, fraud below threshold.
  v_qualified := p->>'part_ab' = 'yes' and v_in_scope and v_dup is null
                 and v_score < coalesce((v_weights->>'qualify_below')::int, 50);
  if v_qualified then
    insert into events (name, lead_id, occurred_at, props, is_test, idempotency_key)
    values ('lead_qualified', v_lead, v_captured, v_props || '{"qual_rule_version":"lq-v1"}',
            v_test, 'lq:' || v_lead);
  end if;

  return jsonb_build_object('lead_id', v_lead, 'replayed', false, 'grade', p->>'lead_grade',
    'state', v_state, 'geo_in_scope', v_in_scope, 'duplicate_of', v_dup,
    'fraud_score', v_score, 'fraud_flags', to_jsonb(v_flags), 'qualified', v_qualified);
end $$;

comment on function lp.intake_lead(jsonb) is
  'PR-04 intake: one transaction per submission. Idempotent on intake_key. Service role only.';
revoke all on function lp.intake_lead(jsonb) from public, anon, authenticated;
grant usage on schema lp to service_role;
grant execute on function lp.intake_lead(jsonb) to service_role;

-- ---------------------------------------------------------------------
-- Interim agent alert log (until the PR-06 router takes over).
-- /api/intake emails Erekle about each new lead, as /api/contact does today.
-- The attempt is recorded as an internal touch, with the can_contact() result
-- stored next to it like every other touch (spec §1 principle 3).
-- ---------------------------------------------------------------------
create or replace function lp.log_agent_alert(p_lead uuid, p_provider text, p_outcome text,
                                              p_provider_message_id text default null)
returns uuid language plpgsql security definer set search_path = lp, public, extensions as $$
declare v_id uuid;
begin
  insert into contact_events (lead_id, channel, direction, purpose, consent_check_result, provider,
                              provider_message_id, outcome, idempotency_key)
  values (p_lead, 'push_internal', 'outbound', 'agent_alert', lp.can_contact(p_lead, 'push_internal', 'agent_alert'),
          left(p_provider, 40), left(p_provider_message_id, 200), p_outcome,
          'agent_alert:email:' || p_lead)
  on conflict (idempotency_key) do nothing
  returning id into v_id;
  return v_id;
end $$;
revoke all on function lp.log_agent_alert(uuid, text, text, text) from public, anon, authenticated;
grant execute on function lp.log_agent_alert(uuid, text, text, text) to service_role;
