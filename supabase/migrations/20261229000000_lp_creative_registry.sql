-- =====================================================================
-- Lead pipeline PR-11: creative registry + linter gate (spec §7).
-- Depends on PR-01..PR-09 migrations. Not applied anywhere (G6): Erekle
-- merges, then applies on a Supabase branch first.
--
-- What this does
--  1. creative_assets gets the asset TEXT (content jsonb: copy, captions,
--     end card, form markup), who saved it, when, and a form key. Every
--     save is a new version: asset_id = {angle}-{hook}-{format}-{length},
--     version = previous + 1. Nothing is ever edited in place.
--  2. lp.asset_freeze() replaced: a version's content, lint result,
--     language, type and carrier approval can never change after insert
--     (before, only after approval). Approval can be set once. Status moves
--     only along: draft → retired; linted → approved | retired;
--     approved → live | killed | retired; live ↔ paused; live | paused →
--     killed | retired; killed → retired.
--  3. lp.asset_insert_check() (every writer, not just the form):
--       - a new row starts as 'draft' (lint failed) or 'linted' (lint
--         passed), never approved;
--       - a lint result that says pass must have no FAIL finding and must
--         match the row (type, language); and the database re-checks the
--         hardest rules itself: the CMS disclaimer sentences present (L-09),
--         no SHIP (L-13), no free-text box (L-12), carrier names only with
--         carrier approval (L-05), English only until PR-19 (KA/RU
--         disclaimer wording). A forged "pass" for text that breaks these is
--         refused as lint_mismatch.
--  4. Approval (G1) needs status 'linted' and the newest version; when the
--     linter found a carrier name, it also needs carrier_approval =
--     'APPROVED' with an approval ID (G4). Checked in the trigger, so it
--     holds for every writer.
--  5. Going live between Jan 1 and Mar 31 (Eastern) is refused for an asset
--     whose copy asks people to switch plans (Dec 20 2026 decision: no
--     targeting of Medicare Advantage members to switch in that window).
--  6. Agent functions (signed-in agent with TOTP only): agent_save_asset,
--     agent_approve_asset, agent_set_asset_status, agent_assets. Each writes
--     audit_log. The direct-update RLS policy on creative_assets is dropped:
--     the agent changes assets only through these functions.
--  7. Grants: every lp function closed again, then the explicit list (PR-06
--     rule: every lp migration ends with the same revoke + grants).
--
-- Retention: marketing assets 6 years (Dec 20 2026 decision), never deleted
-- (approval proof). Asset text holds no personal data (no client names: the
-- recording checklist and README say so).
-- =====================================================================

set search_path = lp, public, extensions;

-- ---------------------------------------------------------------------
-- 1. Columns
-- ---------------------------------------------------------------------
alter table lp.creative_assets
  add column if not exists hook_id         text,
  add column if not exists format          text,
  add column if not exists length_code     text,
  add column if not exists content         jsonb,
  add column if not exists created_at      timestamptz not null default now(),
  add column if not exists created_by      text,
  add column if not exists idempotency_key text;

create unique index if not exists creative_assets_idem on lp.creative_assets(idempotency_key)
  where idempotency_key is not null;
create index if not exists creative_assets_created on lp.creative_assets(created_at desc);

alter table lp.creative_assets
  add constraint asset_content_shape check (
    content is null or (jsonb_typeof(content) = 'object'
      and jsonb_typeof(content->'copy') = 'string'
      and length(content->>'copy') <= 20000
      and (content->'captions' is null or jsonb_typeof(content->'captions') = 'array')
      and length(coalesce(content->>'end_card', '')) <= 2000
      and length(coalesce(content->>'form_html', '')) <= 20000)),
  add constraint asset_format check (format is null or format in ('vid','img','post','page','email','sms','script')),
  add constraint asset_lint_shape check (
    jsonb_typeof(compliance_lint_result) = 'object'
    and jsonb_typeof(compliance_lint_result->'pass') = 'boolean');

drop policy if exists agent_upd_asset on lp.creative_assets;

-- ---------------------------------------------------------------------
-- 2. Helpers
-- ---------------------------------------------------------------------
-- Jan 1 – Mar 31 in Eastern time: the Medicare Advantage Open Enrollment Period.
create or replace function lp.in_ma_oep(p_at timestamptz default now()) returns boolean
language sql stable set search_path = lp, public as $$
  select extract(month from (p_at at time zone 'America/New_York')) <= 3;
$$;

-- All the asset's words in one string (copy, captions, end card), spaces collapsed.
create or replace function lp.asset_text(p_content jsonb) returns text
language sql immutable set search_path = lp, public as $$
  select regexp_replace(
           coalesce(p_content->>'copy', '') || ' ' ||
           coalesce((select string_agg(x, ' ') from jsonb_array_elements_text(
                      case when jsonb_typeof(p_content->'captions') = 'array' then p_content->'captions' else '[]' end) x), '') || ' ' ||
           coalesce(p_content->>'end_card', ''),
         '\s+', ' ', 'g');
$$;

create or replace function lp.asset_transition_ok(p_from text, p_to text) returns boolean
language sql immutable set search_path = lp, public as $$
  select p_from = p_to or (p_from, p_to) in (
    ('draft','retired'),
    ('linted','approved'), ('linted','retired'),
    ('approved','live'), ('approved','killed'), ('approved','retired'),
    ('live','paused'), ('live','killed'), ('live','retired'),
    ('paused','live'), ('paused','killed'), ('paused','retired'),
    ('killed','retired'));
$$;

-- ---------------------------------------------------------------------
-- 3. Insert check (every writer)
-- ---------------------------------------------------------------------
create or replace function lp.asset_insert_check() returns trigger
language plpgsql security definer set search_path = lp, public, extensions as $$
declare
  lint jsonb := new.compliance_lint_result;
  pass boolean := coalesce((lint->>'pass')::boolean, false);
  txt text := lp.asset_text(new.content);
  has_carrier boolean;
begin
  if new.approved_at is not null or new.approved_by is not null then
    raise exception 'asset_not_approved_on_insert: a new version starts unapproved; approve it afterwards';
  end if;
  if new.status <> (case when pass then 'linted' else 'draft' end) then
    raise exception 'asset_status: a new version starts as % (lint %)', case when pass then 'linted' else 'draft' end,
      case when pass then 'passed' else 'failed' end;
  end if;
  if not pass then return new; end if;

  if new.content is null then
    raise exception 'lint_mismatch: a passing asset must store the text that was checked';
  end if;
  if exists (select 1 from jsonb_array_elements(coalesce(lint->'findings', '[]')) f where f->>'severity' = 'fail') then
    raise exception 'lint_mismatch: lint says pass but lists a FAIL finding';
  end if;
  if coalesce(lint->>'asset_type', '') <> new.asset_type or coalesce(lint->>'language', '') <> new.language then
    raise exception 'lint_mismatch: lint result is for another asset type or language';
  end if;
  -- L-09 (KA/RU disclaimer wording comes with PR-19; until then English only)
  if new.language <> 'en' then
    raise exception 'lint_mismatch: Georgian/Russian assets cannot pass until the KA/RU disclaimer is approved (PR-19)';
  end if;
  if new.asset_type <> 'sms_template' and (
       position('We do not offer every plan available in your area.' in txt) = 0
    or position('Please contact Medicare.gov or 1-800-MEDICARE to get information on all of your options.' in txt) = 0) then
    raise exception 'lint_mismatch: the TPMO disclaimer is not in the text (L-09)';
  end if;
  -- L-13
  if txt ~ '\mSHIP\M' or txt ~* 'state health insurance assistance|\mHIICAP\M|\mPA MEDI\M' then
    raise exception 'lint_mismatch: SHIP is mentioned (L-13)';
  end if;
  -- L-12
  if coalesce(new.content->>'form_html', '') ~* '<textarea' or coalesce(new.content->>'copy', '') ~* '<textarea' then
    raise exception 'lint_mismatch: a free-text box (L-12)';
  end if;
  -- L-05
  has_carrier := txt ~* '\m(aetna|humana|unitedhealthcare|united healthcare|uhc|wellpoint|healthfirst|metroplus|emblem|emblemhealth|anthem|cigna|wellcare|braven)\M'
              or txt ~ '\m(Clover|Devoted|Horizon|Jefferson)\M';
  if has_carrier and not (coalesce((lint->>'needs_carrier_approval')::boolean, false)
                          and new.carrier_approval = 'APPROVED' and new.carrier_approval_id is not null) then
    raise exception 'lint_mismatch: an insurance company is named without carrier approval (L-05)';
  end if;
  return new;
end $$;

drop trigger if exists asset_insert_check on lp.creative_assets;
create trigger asset_insert_check before insert on lp.creative_assets
  for each row execute function lp.asset_insert_check();

-- ---------------------------------------------------------------------
-- 4. Freeze + status machine + G4 + MA window (every writer)
-- ---------------------------------------------------------------------
create or replace function lp.asset_freeze() returns trigger
language plpgsql security definer set search_path = lp, public as $$
begin
  if new.asset_id <> old.asset_id or new.version <> old.version or new.angle_id <> old.angle_id
     or new.concept_id is distinct from old.concept_id or new.language <> old.language
     or new.asset_type <> old.asset_type or new.storage_uri <> old.storage_uri
     or new.content_sha256 <> old.content_sha256 or new.content is distinct from old.content
     or new.compliance_lint_result <> old.compliance_lint_result
     or new.carrier_approval <> old.carrier_approval or new.carrier_approval_id is distinct from old.carrier_approval_id
     or new.hook_id is distinct from old.hook_id or new.format is distinct from old.format
     or new.length_code is distinct from old.length_code or new.created_at <> old.created_at
     or new.created_by is distinct from old.created_by or new.idempotency_key is distinct from old.idempotency_key
     or new.retention_until < old.retention_until then
    raise exception 'asset_immutable: an asset version never changes; save version % instead', old.version + 1;
  end if;
  if old.approved_at is not null and (new.approved_at is distinct from old.approved_at
                                      or new.approved_by is distinct from old.approved_by) then
    raise exception 'asset_immutable: approval is set once';
  end if;
  if not lp.asset_transition_ok(old.status, new.status) then
    raise exception 'bad_transition: % → % is not allowed', old.status, new.status;
  end if;
  if new.status = 'approved' and old.status <> 'approved' then
    if new.approved_at is null or new.approved_by is null then
      raise exception 'bad_transition: approved needs who and when';
    end if;
    if coalesce((new.compliance_lint_result->>'needs_carrier_approval')::boolean, false)
       and new.carrier_approval <> 'APPROVED' then
      raise exception 'needs_carrier_approval: the text names an insurance company; enter the carrier approval ID first (G4)';
    end if;
  end if;
  if new.approved_at is not null and old.approved_at is null and new.status <> 'approved' then
    raise exception 'bad_transition: set approval together with status approved';
  end if;
  if new.status = 'live' and old.status <> 'live'
     and coalesce((new.compliance_lint_result->>'ma_switch')::boolean, false) and lp.in_ma_oep(now()) then
    raise exception 'ma_oep_no_switch: this asset asks people to switch plans; it cannot go live from January 1 to March 31';
  end if;
  return new;
end $$;
-- (trigger asset_freeze from PR-01 already calls lp.asset_freeze())

-- ---------------------------------------------------------------------
-- 5. Agent functions
-- ---------------------------------------------------------------------
/*
  Save a new version of an asset (always a new row).
  p: key, angle_id, hook_id, format, length, concept_id, language,
     content {copy, captions[], end_card, form_html},
     carrier_approval, carrier_approval_id, lint (the lib/lint.ts result)
*/
create or replace function lp.agent_save_asset(p jsonb) returns jsonb
language plpgsql security definer set search_path = lp, public, extensions as $$
declare
  k text;
  v_angle text := p->>'angle_id';
  v_hook text := p->>'hook_id';
  v_format text := p->>'format';
  v_len text := p->>'length';
  v_concept text := nullif(p->>'concept_id', '');
  v_lang text := p->>'language';
  v_content jsonb := p->'content';
  v_lint jsonb := p->'lint';
  v_ca text := coalesce(p->>'carrier_approval', 'NONE');
  v_caid text := nullif(p->>'carrier_approval_id', '');
  v_type text;
  v_asset text;
  v_version int;
  v_label text;
  r creative_assets;
  bad text;
begin
  if not lp.is_admin() then raise exception 'not an admin with a TOTP-verified session' using errcode = '42501'; end if;
  select x into bad from jsonb_object_keys(p) x
   where x not in ('key','angle_id','hook_id','format','length','concept_id','language','content',
                   'carrier_approval','carrier_approval_id','lint') limit 1;
  if bad is not null then perform lp.agent_bad('extra_field', 'unexpected field ' || bad); end if;
  k := lp.agent_key(p);

  select * into r from creative_assets where idempotency_key = k;
  if found then
    return jsonb_build_object('asset_id', r.asset_id, 'version', r.version, 'status', r.status, 'replayed', true);
  end if;

  if coalesce(v_angle, '') !~ '^A-?[A-Z0-9]{1,8}(-[A-Z0-9]{1,8}){0,3}$' then perform lp.agent_bad('bad_angle', 'angle id like A-T65-GI'); end if;
  if coalesce(v_hook, '') !~ '^H[0-9]{1,2}$' then perform lp.agent_bad('bad_hook', 'hook id like H1'); end if;
  if coalesce(v_len, '') !~ '^[a-z0-9]{1,6}$' then perform lp.agent_bad('bad_length', 'length like 45 (seconds) or 1x1'); end if;
  if v_concept is not null and v_concept !~ '^[A-Za-z0-9-]{1,24}$' then perform lp.agent_bad('bad_concept', 'concept id: letters, digits, -'); end if;
  v_type := case v_format when 'vid' then 'video' when 'img' then 'image' when 'post' then 'post' when 'page' then 'page'
                          when 'email' then 'email_template' when 'sms' then 'sms_template' when 'script' then 'script' end;
  if v_type is null then perform lp.agent_bad('bad_format', 'pick the format'); end if;
  if coalesce(v_lang, '') not in ('en','ka','ru') then perform lp.agent_bad('bad_language', 'pick the language'); end if;
  if v_ca not in ('NONE','PENDING','APPROVED') then perform lp.agent_bad('bad_carrier_approval', 'pick NONE, PENDING or APPROVED'); end if;
  if v_ca = 'APPROVED' and not lp.agent_ref_ok(v_caid) or (v_ca = 'APPROVED' and v_caid is null) then
    perform lp.agent_bad('bad_carrier_approval', 'an approved carrier review needs its approval ID');
  end if;
  if v_ca <> 'APPROVED' then v_caid := null; end if;
  if v_content is null or jsonb_typeof(v_content) <> 'object' or jsonb_typeof(v_content->'copy') <> 'string' then
    perform lp.agent_bad('bad_content', 'the asset text is missing');
  end if;
  select x into bad from jsonb_object_keys(v_content) x where x not in ('copy','captions','end_card','form_html') limit 1;
  if bad is not null then perform lp.agent_bad('extra_field', 'unexpected content field ' || bad); end if;
  if length(v_content->>'copy') > 20000 or length(coalesce(v_content->>'end_card', '')) > 2000
     or length(coalesce(v_content->>'form_html', '')) > 20000
     or (v_content->'captions' is not null and (jsonb_typeof(v_content->'captions') <> 'array'
         or jsonb_array_length(v_content->'captions') > 40
         or exists (select 1 from jsonb_array_elements(v_content->'captions') c
                    where jsonb_typeof(c) <> 'string' or length(c #>> '{}') > 200))) then
    perform lp.agent_bad('bad_content', 'text too long (copy 20,000, end card 2,000, 40 captions of 200)');
  end if;
  if v_lint is null or jsonb_typeof(v_lint) <> 'object' or jsonb_typeof(v_lint->'pass') <> 'boolean'
     or jsonb_typeof(v_lint->'findings') <> 'array' or coalesce(v_lint->>'version', '') = '' then
    perform lp.agent_bad('bad_lint', 'the linter did not run; nothing saved');
  end if;

  v_asset := v_angle || '-' || v_hook || '-' || v_format || '-' || v_len;
  perform pg_advisory_xact_lock(hashtext('lp.asset:' || v_asset));
  select coalesce(max(version), 0) + 1 into v_version from creative_assets where asset_id = v_asset;
  select label into v_label from admins where user_id = auth.uid();

  insert into creative_assets(asset_id, version, angle_id, concept_id, language, asset_type, storage_uri, content_sha256,
                              compliance_lint_result, carrier_approval, carrier_approval_id, status, retention_until,
                              hook_id, format, length_code, content, created_by, idempotency_key)
  values (v_asset, v_version, v_angle, v_concept, v_lang, v_type,
          'lp:creative_assets/' || v_asset || '/v' || v_version,
          encode(digest(v_content::text, 'sha256'), 'hex'),
          v_lint, v_ca, v_caid,
          case when (v_lint->>'pass')::boolean then 'linted' else 'draft' end,
          (current_date + make_interval(years => lp.agent_years('marketing_asset')))::date,
          v_hook, v_format, v_len, v_content, v_label, k)
  returning * into r;

  insert into audit_log(actor, action, entity, entity_id, detail)
  values ('agent', 'asset_saved', 'creative_assets', r.asset_id || '/v' || r.version,
          jsonb_build_object('pass', (v_lint->>'pass')::boolean, 'lint_version', v_lint->>'version',
                             'sha256', r.content_sha256, 'carrier_approval', r.carrier_approval));
  return jsonb_build_object('asset_id', r.asset_id, 'version', r.version, 'status', r.status, 'replayed', false);
end $$;

-- G1 (and G4 when a carrier is named). p_sha256 = the hash of the text the
-- agent was shown; if it does not match, nothing is approved.
create or replace function lp.agent_approve_asset(p_asset_id text, p_version int, p_sha256 text) returns jsonb
language plpgsql security definer set search_path = lp, public, extensions as $$
declare r creative_assets; v_label text;
begin
  if not lp.is_admin() then raise exception 'not an admin with a TOTP-verified session' using errcode = '42501'; end if;
  select * into r from creative_assets where asset_id = p_asset_id and version = p_version for update;
  if not found then perform lp.agent_bad('not_found', 'no such asset version'); end if;
  if r.content_sha256 is distinct from p_sha256 then perform lp.agent_bad('changed', 'the text changed after the page loaded'); end if;
  if r.status <> 'linted' then
    perform lp.agent_bad(case when r.approved_at is not null then 'already_approved' else 'not_linted' end,
                         'only a version that passed the linter and is not yet approved can be approved');
  end if;
  if exists (select 1 from creative_assets where asset_id = p_asset_id and version > p_version) then
    perform lp.agent_bad('not_newest', 'a newer version exists; approve that one');
  end if;
  if coalesce((r.compliance_lint_result->>'needs_carrier_approval')::boolean, false) and r.carrier_approval <> 'APPROVED' then
    perform lp.agent_bad('needs_carrier_approval', 'names an insurance company; save a new version with the carrier approval ID');
  end if;
  select label into v_label from admins where user_id = auth.uid();
  update creative_assets set approved_by = v_label, approved_at = now(), status = 'approved'
   where asset_id = p_asset_id and version = p_version returning * into r;
  insert into audit_log(actor, action, entity, entity_id, detail)
  values ('agent', 'asset_approved', 'creative_assets', r.asset_id || '/v' || r.version,
          jsonb_build_object('sha256', r.content_sha256, 'lint_version', r.compliance_lint_result->>'version',
                             'g4', coalesce((r.compliance_lint_result->>'needs_carrier_approval')::boolean, false),
                             'carrier_approval_id', r.carrier_approval_id));
  return jsonb_build_object('asset_id', r.asset_id, 'version', r.version, 'status', r.status, 'approved_at', r.approved_at);
end $$;

-- Live / paused / killed / retired. Publishing itself stays manual (spec §7).
create or replace function lp.agent_set_asset_status(p_asset_id text, p_version int, p_to text, p_platforms text[] default null)
returns jsonb language plpgsql security definer set search_path = lp, public, extensions as $$
declare r creative_assets; v_from text;
begin
  if not lp.is_admin() then raise exception 'not an admin with a TOTP-verified session' using errcode = '42501'; end if;
  if p_to not in ('live','paused','killed','retired') then perform lp.agent_bad('bad_status', 'pick live, paused, killed or retired'); end if;
  if p_platforms is not null and not (p_platforms <@ array['google_ads','meta','youtube','tiktok','nextdoor','organic','partner','email','website']) then
    perform lp.agent_bad('bad_platform', 'unknown platform');
  end if;
  select * into r from creative_assets where asset_id = p_asset_id and version = p_version for update;
  if not found then perform lp.agent_bad('not_found', 'no such asset version'); end if;
  v_from := r.status;
  if not lp.asset_transition_ok(v_from, p_to) or v_from = p_to then
    perform lp.agent_bad('bad_transition', v_from || ' → ' || p_to || ' is not allowed');
  end if;
  if p_to = 'live' and coalesce((r.compliance_lint_result->>'ma_switch')::boolean, false) and lp.in_ma_oep(now()) then
    perform lp.agent_bad('ma_oep_no_switch', 'asks people to switch plans; not live from January 1 to March 31');
  end if;
  update creative_assets set
    status = p_to,
    platforms = case when p_to = 'live' and p_platforms is not null
                     then (select array_agg(distinct x order by x) from unnest(platforms || p_platforms) x) else platforms end,
    live_dates = case
      when p_to = 'live' and live_dates is null then daterange(current_date, null, '[)')
      when p_to in ('killed','retired') and live_dates is not null and upper_inf(live_dates)
        then daterange(lower(live_dates), greatest(lower(live_dates), current_date) + 1, '[)')
      else live_dates end
   where asset_id = p_asset_id and version = p_version returning * into r;
  insert into audit_log(actor, action, entity, entity_id, detail)
  values ('agent', 'asset_status', 'creative_assets', r.asset_id || '/v' || r.version,
          jsonb_build_object('from', v_from, 'to', p_to, 'platforms', to_jsonb(r.platforms)));
  return jsonb_build_object('asset_id', r.asset_id, 'version', r.version, 'status', r.status);
end $$;

-- Every version, newest first (small table: one agent).
create or replace function lp.agent_assets() returns jsonb
language plpgsql stable security definer set search_path = lp, public, extensions as $$
begin
  if not lp.is_admin() then raise exception 'not an admin with a TOTP-verified session' using errcode = '42501'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object(
      'asset_id', a.asset_id, 'version', a.version, 'angle_id', a.angle_id, 'hook_id', a.hook_id, 'format', a.format,
      'length_code', a.length_code, 'concept_id', a.concept_id, 'language', a.language, 'asset_type', a.asset_type,
      'content', a.content, 'content_sha256', a.content_sha256, 'lint', a.compliance_lint_result,
      'carrier_approval', a.carrier_approval, 'carrier_approval_id', a.carrier_approval_id,
      'approved_by', a.approved_by, 'approved_at', a.approved_at, 'status', a.status, 'platforms', a.platforms,
      'live_from', lower(a.live_dates), 'live_until', upper(a.live_dates),
      'spend', a.spend, 'impressions', a.impressions, 'lead_submitted', a.lead_submitted,
      'lead_qualified', a.lead_qualified, 'qualified_call', a.qualified_call, 'enrollment', a.enrollment,
      'created_at', a.created_at, 'created_by', a.created_by,
      'newest', not exists (select 1 from creative_assets n where n.asset_id = a.asset_id and n.version > a.version))
    order by a.created_at desc, a.asset_id, a.version desc) from creative_assets a), '[]');
end $$;

-- ---------------------------------------------------------------------
-- 6. Grants (everything else stays closed)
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
                          lp.agent_set_asset_status(text, int, text, text[]), lp.agent_assets()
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
