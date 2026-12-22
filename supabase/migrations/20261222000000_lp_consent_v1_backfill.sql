-- =====================================================================
-- Lead pipeline PR-03: consent text v1 (EN), G2 approval, legacy backfill
-- Depends on 20261221000000_lead_pipeline_v1.sql (PR-01).
-- Apply on a Supabase BRANCH first. Production apply = G6 (Erekle merges).
--
-- What this does
--  1. G2 hardening: a consent text can only become "approved" through
--     lp.approve_consent_text(), which an admin with a TOTP-verified
--     session (aal2) calls from /admin/consent. Every approval writes a
--     hash-chained audit_log row. Once approved, the row is frozen by the
--     PR-01 trigger ctv_immutable (edit or delete raises P0001).
--  2. Inserts consent text v1 (English) as a DRAFT. Nothing can record a
--     consent grant against it until Erekle approves it (consent_hash_check).
--  3. lp.backfill_legacy() copies public.contacts into lp.leads (bridged by
--     legacy_contact_id) with one 'agent_entry' consent grant each, and
--     public.sms_opt_outs into lp.suppression_list (hashed). Idempotent.
--     Legacy grants never include 'text' (no 10DLC-grade proof; spec §3).
--  4. A trigger mirrors every new STOP in public.sms_opt_outs into
--     lp.suppression_list, so the old SMS webhook keeps working unchanged.
--
-- public.* tables are read, never modified (except the new mirror trigger).
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. consent_text_versions: legacy flag + approval pair
-- ---------------------------------------------------------------------
alter table lp.consent_text_versions
  add column if not exists legacy boolean not null default false;
comment on column lp.consent_text_versions.legacy is
  'true = wording used before the lp pipeline (public.contacts.consent_text_version). Text not stored here; rendered_text is the version tag and the real wording is in git history (lib/consent.ts, lib/form-strings.ts).';

alter table lp.consent_text_versions
  add constraint approval_pair check ((approved_at is null) = (approved_by is null));

-- Approval may only happen inside lp.approve_consent_text() (or the legacy
-- backfill), which set a transaction-local flag. A direct UPDATE/INSERT that
-- sets approved_at, even with the service role, is refused, so no approval
-- can skip the audit row.
create or replace function lp.ctv_approval_guard() returns trigger language plpgsql as $$
begin
  if new.approved_at is not null
     and (tg_op = 'INSERT' or old.approved_at is null)
     and coalesce(current_setting('lp.approving', true), '') <> 'on' then
    raise exception 'consent text % can only be approved through lp.approve_consent_text() (G2)', new.id
      using errcode = 'P0001';
  end if;
  return new;
end $$;
drop trigger if exists ctv_approval_guard on lp.consent_text_versions;
create trigger ctv_approval_guard before insert or update on lp.consent_text_versions
  for each row execute function lp.ctv_approval_guard();

-- PR-01 let the agent UPDATE consent texts directly over the API. That path
-- would set approved_at with no audit row and no hash confirmation, so it is
-- replaced by the RPC below. Draft edits go through a reviewed PR.
drop policy if exists agent_upd_ctv on lp.consent_text_versions;

-- ---------------------------------------------------------------------
-- 2. Admin = listed in lp.admins AND signed in with TOTP (aal2)
-- ---------------------------------------------------------------------
-- Spec §12: admin auth is magic link + TOTP. Enforcing aal2 here means a
-- stolen magic link alone reads nothing, whatever the web app does.
create or replace function lp.is_admin() returns boolean
language sql stable security definer set search_path = lp, public, extensions as $$
  select exists (select 1 from lp.admins where user_id = auth.uid())
     and coalesce(auth.jwt() ->> 'aal', '') = 'aal2';
$$;

-- ---------------------------------------------------------------------
-- 3. G2: approve a draft consent text
-- ---------------------------------------------------------------------
-- p_sha256 is the hash of the text the agent was shown. If the draft changed
-- after the page loaded, the hashes differ and nothing is approved.
create or replace function lp.approve_consent_text(p_id text, p_sha256 text)
returns jsonb language plpgsql security definer set search_path = lp, public, extensions as $$
declare v lp.consent_text_versions; who text;
begin
  if not lp.is_admin() then
    raise exception 'not an admin with a TOTP-verified session' using errcode = '42501';
  end if;
  select * into v from lp.consent_text_versions where id = p_id for update;
  if v.id is null then raise exception 'consent text % not found', p_id using errcode = 'P0002'; end if;
  if v.approved_at is not null then
    raise exception 'consent text % is already approved (frozen)', p_id using errcode = 'P0001';
  end if;
  if v.sha256 <> lower(coalesce(p_sha256, '')) then
    raise exception 'consent text % changed since it was shown; reload and read it again', p_id
      using errcode = 'P0001';
  end if;
  select label into who from lp.admins where user_id = auth.uid();

  perform set_config('lp.approving', 'on', true);
  update lp.consent_text_versions
     set approved_by = who, approved_at = now()
   where id = p_id
  returning * into v;
  perform set_config('lp.approving', 'off', true);

  insert into lp.audit_log(actor, action, entity, entity_id, detail)
  values ('agent', 'consent_text_approved', 'consent_text_versions', v.id,
          jsonb_build_object('sha256', v.sha256, 'language', v.language, 'channels', v.channels,
                             'approved_by', v.approved_by, 'user_id', auth.uid()));

  return jsonb_build_object('id', v.id, 'sha256', v.sha256, 'approved_by', v.approved_by,
                            'approved_at', v.approved_at);
end $$;
comment on function lp.approve_consent_text is
  'G2. Only path to approve a consent text. Admin + aal2 required; hash must match what was shown; writes audit_log; row is frozen afterwards.';

-- ---------------------------------------------------------------------
-- 4. API grants for the admin pages (signed-in agent only)
-- ---------------------------------------------------------------------
-- RLS (FORCE, PR-01) still decides which rows: agent_read requires is_admin().
-- anon keeps no access to the schema at all.
grant usage on schema lp to authenticated;
grant select on lp.admins, lp.consent_text_versions to authenticated;
revoke all on function lp.approve_consent_text(text, text) from public, anon;
grant execute on function lp.approve_consent_text(text, text) to authenticated;
grant execute on function lp.is_admin() to authenticated;

-- ---------------------------------------------------------------------
-- 5. Consent text v1 (English) — DRAFT, waiting for G2
-- ---------------------------------------------------------------------
-- Must equal renderConsentText(CONSENT_TEXT_V1) in lib/lp/consent-text.ts
-- byte for byte; scripts/test-lp-consent.mjs fails the build otherwise.
-- One text covers the three separate, unchecked boxes. A grant records only
-- the boxes the person actually ticked (consent_records.channels).
insert into lp.consent_text_versions (id, language, rendered_text, sha256, channels, recipient)
select id, 'en', t, encode(digest(t, 'sha256'), 'hex'), array['call','text','email'], 'Erekle Niniashvili / Aegis Sage'
from (values ('lp-consent-en-2026-12-v1', $consent_v1$Choose how Erekle Niniashvili of Aegis Sage may contact you. Each box is separate and optional. Leave a box unchecked if you do not want that kind of contact.
[call] Erekle Niniashvili of Aegis Sage may call me at the phone number I entered about my Medicare insurance options.
[text] Erekle Niniashvili of Aegis Sage may send me text messages, including automated ones, at the phone number I entered about my Medicare insurance options. Message frequency varies. Message and data rates may apply. Reply STOP to opt out or HELP for help.
[email] Erekle Niniashvili of Aegis Sage may email me at the email address I entered about my Medicare insurance options.
Agreeing is not a condition of buying anything. You can withdraw permission at any time by telling Erekle, replying STOP to a text, or using the link in an email. Submitting this form is a request for information, not an application, and it does not enroll you in anything.$consent_v1$)) as v(id, t)
on conflict (id) do nothing;

-- ---------------------------------------------------------------------
-- 6. Legacy backfill: public.contacts + public.sms_opt_outs → lp
-- ---------------------------------------------------------------------
create or replace function lp.normalize_us_phone(p text) returns text
language sql immutable as $$
  select case
    when d ~ '^1[2-9][0-9]{9}$' then '+' || d
    when d ~ '^[2-9][0-9]{9}$'  then '+1' || d
  end
  from (select regexp_replace(coalesce(p, ''), '[^0-9]', '', 'g') as d) s;
$$;

-- State from the first three ZIP digits (USPS prefixes). Only the three
-- in-scope states are named; everything else is OTHER.
create or replace function lp.state_from_zip(p_zip text) returns text
language sql immutable as $$
  select case
    when p_zip !~ '^[0-9]{5}$' then null
    when left(p_zip,3)::int between 70 and 89   then 'NJ'
    when left(p_zip,3)::int = 5 or left(p_zip,3)::int = 63
      or left(p_zip,3)::int between 100 and 149 then 'NY'
    when left(p_zip,3)::int between 150 and 196 then 'PA'
    else 'OTHER'
  end;
$$;

create or replace function lp.backfill_legacy() returns jsonb
language plpgsql security definer set search_path = lp, public, extensions as $$
declare
  c record; v_id text; v_lead uuid; v_phone text; v_hash text; v_state text; v_ch text[];
  v_lang text; n_leads int := 0; n_consent int := 0; n_skipped_zip int := 0;
  n_no_consent int := 0; n_supp int := 0; n_supp_skipped int := 0; n_versions int := 0;
  o record; result jsonb;
begin
  if lp.hash_phone('+12015550100') is null then
    raise exception 'Vault secret phone_pepper is missing; set it before running lp.backfill_legacy()';
  end if;

  perform set_config('lp.approving', 'on', true);

  -- 6a. One legacy consent version per tag found in public.contacts.
  for c in select distinct consent_text_version as tag from public.contacts
           where consent_text_version is not null loop
    v_id := 'legacy-' || c.tag;
    v_lang := case when c.tag like '%-ka-%' then 'ka' when c.tag like '%-ru-%' then 'ru' else 'en' end;
    insert into consent_text_versions (id, language, rendered_text, sha256, channels, recipient,
                                       approved_by, approved_at, legacy)
    values (v_id, v_lang, c.tag, encode(digest(c.tag, 'sha256'), 'hex'),
            case when c.tag like 'homepage-capture-%' then array['email']
                 when c.tag like 'article-review-form-%' then array['call']
                 else array['call','email'] end,
            'Erekle Niniashvili / Aegis Sage',
            'legacy (in use before the lp pipeline)', now(), true)
    on conflict (id) do nothing;
    if found then n_versions := n_versions + 1; end if;
  end loop;

  -- 6b. Leads + consent grants.
  for c in
    select * from public.contacts ct
    where not exists (select 1 from leads l where l.legacy_contact_id = ct.id)
    order by ct.created_at
  loop
    if coalesce(c.zip, '') !~ '^[0-9]{5}$' then
      -- lp.leads.zip is required; no ZIP is invented. The row stays in public.contacts.
      n_skipped_zip := n_skipped_zip + 1;
      continue;
    end if;
    v_phone := lp.normalize_us_phone(c.phone);
    v_hash  := case when v_phone is not null then lp.hash_phone(v_phone) end;
    v_state := lp.state_from_zip(c.zip);

    insert into leads (created_at, legacy_contact_id, full_name, phone_e164, phone_hash, email, zip, state,
                       part_ab, turning_65, need_category, language_pref, source_channel, lead_grade,
                       geo_in_scope, status, retention_until)
    values (
      c.created_at, c.id, c.name, v_phone, v_hash, nullif(trim(c.email), ''), c.zip, v_state,
      case c.context ->> 'partsAB' when 'yes' then 'yes' when 'no' then 'no' else 'not_sure' end,
      coalesce(c.topic = 'I am turning 65 soon', false),
      case c.topic
        when 'I am turning 65 soon' then 'new_to_medicare'
        when 'I am losing employer coverage' then 'new_to_medicare'
        when 'I want to review my current coverage' then 'review_current_plan'
        else 'other' end,
      case when c.consent_text_version like '%-ka-%' then 'ka'
           when c.consent_text_version like '%-ru-%' then 'ru' else 'en' end,
      'legacy_contacts',
      case when c.lead_score in ('A','B','C') then c.lead_score end,
      v_state in ('NJ','NY','PA'),
      case when c.handled_at is not null then 'contacted' else 'new' end,
      (c.created_at::date + interval '6 years')::date
    )
    returning id into v_lead;
    n_leads := n_leads + 1;

    if c.consent_text_version is null then
      n_no_consent := n_no_consent + 1;
      continue;
    end if;

    select array_agg(ch) into v_ch
    from unnest((select channels from consent_text_versions where id = 'legacy-' || c.consent_text_version)) ch
    where (ch = 'call' and v_phone is not null)
       or (ch = 'email' and nullif(trim(c.email), '') is not null);
    if v_ch is null then
      n_no_consent := n_no_consent + 1;
      continue;
    end if;

    insert into consent_records (lead_id, kind, channels, consent_text_version_id, rendered_text_sha256,
                                 source, captured_at, ip_address, user_agent, idempotency_key, retention_until)
    values (v_lead, 'grant', v_ch, 'legacy-' || c.consent_text_version,
            encode(digest(c.consent_text_version, 'sha256'), 'hex'),
            'agent_entry', coalesce(c.consent_at, c.created_at),
            case when c.ip_address ~ '^[0-9a-fA-F:.]+$' then c.ip_address::inet end,
            c.user_agent, 'legacy-contact:' || c.id,
            (coalesce(c.consent_at, c.created_at)::date + interval '6 years')::date)
    on conflict (idempotency_key) do nothing;
    if found then n_consent := n_consent + 1; end if;
  end loop;

  perform set_config('lp.approving', 'off', true);

  -- 6c. SMS opt-outs → suppression (text). A later START is not carried
  -- over: legacy consent never covers text, so re-permission needs a new
  -- web or recorded grant, which can_contact() orders after the suppression.
  for o in select * from public.sms_opt_outs loop
    v_phone := lp.normalize_us_phone(o.phone);
    if v_phone is null then n_supp_skipped := n_supp_skipped + 1; continue; end if;
    v_hash := lp.hash_phone(v_phone);
    if exists (select 1 from suppression_list s where s.phone_hash = v_hash and s.channel = 'text'
               and s.source_ref = 'legacy:sms_opt_outs') then
      continue;
    end if;
    insert into suppression_list (phone_hash, channel, reason, source_ref, created_at)
    values (v_hash, 'text',
            case o.reason when 'stop_keyword' then 'stop_keyword'
                          when 'provider' then 'unsubscribe' else 'verbal_request' end,
            'legacy:sms_opt_outs', o.opted_out_at);
    n_supp := n_supp + 1;
  end loop;

  result := jsonb_build_object(
    'legacy_versions_added', n_versions, 'leads_added', n_leads, 'consent_grants_added', n_consent,
    'contacts_skipped_no_valid_zip', n_skipped_zip, 'leads_without_consent_row', n_no_consent,
    'suppressions_added', n_supp, 'opt_outs_skipped_bad_phone', n_supp_skipped,
    'note', 'legacy consent texts stored as version tags (wording in git history); legacy grants exclude text');
  insert into audit_log(actor, action, entity, entity_id, detail)
  values ('job:backfill', 'legacy_backfill', 'leads', null, result);
  return result;
end $$;
revoke all on function lp.backfill_legacy() from public, anon, authenticated;
comment on function lp.backfill_legacy is
  'PR-03. Copies public.contacts → lp.leads + consent_records and public.sms_opt_outs → suppression_list. Idempotent; safe to rerun. Needs Vault secret phone_pepper.';

-- ---------------------------------------------------------------------
-- 7. Mirror new STOPs from public.sms_opt_outs into lp.suppression_list
-- ---------------------------------------------------------------------
-- The SMS webhook upserts public.sms_opt_outs (lib/notify/sms.ts). It must
-- never fail because of lp, so any problem here is a WARNING, not an error.
create or replace function lp.mirror_sms_opt_out() returns trigger
language plpgsql security definer set search_path = lp, public, extensions as $$
declare v_phone text; v_hash text;
begin
  if tg_op = 'UPDATE' and new.opted_out_at is not distinct from old.opted_out_at then
    return new;   -- e.g. a START (opted_in_again_at) — nothing to suppress
  end if;
  begin
    v_phone := lp.normalize_us_phone(new.phone);
    v_hash := case when v_phone is not null then lp.hash_phone(v_phone) end;
    if v_hash is null then
      raise warning 'sms opt-out not mirrored to lp.suppression_list (no phone hash)';
    else
      insert into suppression_list (phone_hash, channel, reason, source_ref, created_at)
      values (v_hash, 'text',
              case new.reason when 'stop_keyword' then 'stop_keyword'
                              when 'provider' then 'unsubscribe' else 'verbal_request' end,
              'mirror:sms_opt_outs', new.opted_out_at);
    end if;
  exception when others then
    raise warning 'sms opt-out mirror failed: %', sqlerrm;
  end;
  return new;
end $$;
revoke all on function lp.mirror_sms_opt_out() from public, anon, authenticated;
drop trigger if exists lp_mirror_opt_out on public.sms_opt_outs;
create trigger lp_mirror_opt_out after insert or update on public.sms_opt_outs
  for each row execute function lp.mirror_sms_opt_out();

-- ---------------------------------------------------------------------
-- 8. Run the backfill now if the pepper is already in Vault
-- ---------------------------------------------------------------------
do $$
begin
  if lp.hash_phone('+12015550100') is null then
    raise notice 'lp.backfill_legacy() skipped: Vault secret phone_pepper not set. Run select lp.backfill_legacy(); after setting it.';
  else
    raise notice 'lp.backfill_legacy(): %', lp.backfill_legacy();
  end if;
end $$;
