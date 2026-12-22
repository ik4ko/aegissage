-- =====================================================================
-- Aegis Sage lead pipeline v1  (Prompt 2 deliverable 3: DATA MODEL)
-- Target: Supabase project oofxhxsjfyuqegicczbu (aegissage-website), Postgres 17
-- Apply on a Supabase BRANCH first. Production apply = G6.
-- Existing tables (contacts, quiz_responses, lead_sync_outbox,
-- notification_deliveries, sms_opt_outs) are KEPT and bridged; see
-- section 3.0 of the spec for KEEP/EXTEND/REPLACE.
-- Invariant IDs (C-xx) noted inline.
-- =====================================================================

create extension if not exists pgcrypto;  -- Supabase installs it in schema `extensions`;
                                          -- functions that call digest() list that schema in search_path
create extension if not exists pg_cron;   -- scheduled jobs ($0)
create extension if not exists pg_net;    -- outbound HTTP from cron ($0)

create schema if not exists lp;           -- lead pipeline
comment on schema lp is 'Consent-first lead pipeline. Service role writes; agent reads via RLS; AI roles read masked views only.';

-- ---------------------------------------------------------------------
-- 0. Roles
-- ---------------------------------------------------------------------
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'lp_ai_reader') then
    create role lp_ai_reader nologin;     -- AI jobs: masked/aggregate views only (C-12)
  end if;
end $$;

-- Agent identity: one row, the agent's Supabase auth user id.
create table lp.admins (
  user_id uuid primary key,              -- auth.users.id
  label   text not null default 'Erekle Niniashvili'
);
create or replace function lp.is_admin() returns boolean
language sql stable security definer set search_path = lp, public as $$
  select exists (select 1 from lp.admins where user_id = auth.uid());
$$;

-- ---------------------------------------------------------------------
-- 1. Config as data (C-01 counts, C-07 retention, C-11 quiet hours)
-- ---------------------------------------------------------------------
create table lp.app_config (
  key         text primary key,
  value       jsonb not null,
  updated_at  timestamptz not null default now(),
  updated_by  text not null
);
comment on table lp.app_config is 'Single source for TPMO counts, disclaimer text, retention years, staffed hours. Changes are audited.';

insert into lp.app_config(key, value, updated_by) values
 ('tpmo_counts', '{
    "bergen-nj":  {"orgs":5,"products":37,"count_date":"2026-11-26","source":"Sunfire/Connect4 ZIP 07020","recheck":"2027-10-01"},
    "hudson-nj":  {"orgs":6,"products":39,"count_date":"2026-11-28","source":"Sunfire recount","recheck":"2027-10-01"}
  }', 'migration'),
 ('tpmo_disclaimer_text', '{
    "version":"cy2027-v1",
    "verified_source":"https://www.ecfr.gov/current/title-42/chapter-IV/subchapter-B/part-422/subpart-V/section-422.2267 (e)(41), amended 91 FR 17583 Apr 6 2026, checked 2026-12-20",
    "en":"We do not offer every plan available in your area. Currently we represent {orgs} organizations which offer {products} products in your area. Please contact Medicare.gov or 1-800-MEDICARE to get information on all of your options.",
    "ka":null, "ru":null,
    "note":"ka/ru must be human-translated and approved (G1) before use; English always shown alongside."
  }', 'migration'),
 ('retention_years', '{"enrollment":10,"soa":10,"sales_call_recording":10,"lead":6,"consent_never_enrolled":6,"contact_log":6,"marketing_asset":6,"audit_log":10}', 'migration'),
 ('staffed_hours', '{"tz":"America/New_York","mon":["09:00","18:00"],"tue":["09:00","18:00"],"wed":["09:00","18:00"],"thu":["09:00","18:00"],"fri":["09:00","18:00"],"sat":null,"sun":null,"holidays":[]}', 'migration'),
 ('quiet_hours', '{"start":"08:00","end":"21:00","tz_rule":"recipient_local","state_overrides":{}}', 'migration'),
 ('max_call_attempts', '{"max":3,"cadence_minutes":[0,120,1440]}', 'migration'),
 ('geo_scope', '{"paid":["NJ","NY"],"organic":["NJ","NY","PA"]}', 'migration');

-- ---------------------------------------------------------------------
-- 2. Generic append-only guard (C-05, design principle 1)
-- ---------------------------------------------------------------------
create or replace function lp.block_mutation() returns trigger language plpgsql as $$
begin
  raise exception 'append-only table %: % not allowed; insert a correcting row instead',
    tg_table_name, tg_op using errcode = 'P0001';
end $$;

-- ---------------------------------------------------------------------
-- 3. Consent language (C-05, G2)
-- ---------------------------------------------------------------------
create table lp.consent_text_versions (
  id            text primary key,                     -- e.g. 'consent-2026-12-v3'
  language      text not null check (language in ('en','ka','ru')),
  rendered_text text not null,                        -- exact text shown
  sha256        text not null,                        -- hex sha256(rendered_text)
  channels      text[] not null check (channels <@ array['call','text','email']),
  recipient     text not null check (recipient = 'Erekle Niniashvili / Aegis Sage'),
  approved_by   text,                                 -- G2: agent name
  approved_at   timestamptz,
  created_at    timestamptz not null default now(),
  constraint sha_matches check (sha256 = encode(digest(rendered_text,'sha256'),'hex'))
);
create trigger ctv_immutable before update or delete on lp.consent_text_versions
  for each row when (old.approved_at is not null) execute function lp.block_mutation();
-- Unapproved drafts may be edited/deleted; once approved_at is set the row is frozen.

-- ---------------------------------------------------------------------
-- 4. Leads (C-06 minimum data)
-- ---------------------------------------------------------------------
create table lp.leads (
  id               uuid primary key default gen_random_uuid(),
  created_at       timestamptz not null default now(),
  legacy_contact_id uuid references public.contacts(id),  -- bridge for existing rows
  full_name        text,                                -- PII
  phone_e164       text check (phone_e164 ~ '^\+1[2-9][0-9]{9}$'),   -- PII
  phone_hash       text,                                -- sha256(pepper||e164); dedupe/suppression
  email            text,                                -- PII; only if email channel consented (see K-06)
  zip              text not null check (zip ~ '^[0-9]{5}$'),
  state            text check (state in ('NJ','NY','PA','OTHER')),
  part_ab          text not null check (part_ab in ('yes','no','not_sure')),
  turning_65       boolean not null,
  need_category    text not null check (need_category in
                     ('new_to_medicare','review_current_plan','plan_ending','help_with_costs','other')),  -- C-06 non-health enum
  language_pref    text not null default 'en' check (language_pref in ('en','ka','ru')),
  source_channel   text not null,                       -- utm_source normalized / 'organic' / 'partner' / 'gbp_call'
  lead_grade       text check (lead_grade in ('A','B','C')),  -- scoreLead(), frozen at intake
  fraud_score      smallint not null default 0 check (fraud_score between 0 and 100),
  fraud_flags      text[] not null default '{}',
  geo_in_scope     boolean not null,
  is_duplicate_of  uuid references lp.leads(id),
  is_test          boolean not null default false,      -- excluded from every report
  status           text not null default 'new' check (status in
                     ('new','contacting','contacted','qualified','soa','enrolled','closed_no','unreachable','redacted')),
  retention_class  text not null default 'lead' check (retention_class in ('lead','enrolled')),
  retention_until  date not null default (current_date + interval '6 years'),
  redacted_at      timestamptz
);
create index leads_phone_hash_idx on lp.leads(phone_hash, created_at desc);
create index leads_created_idx    on lp.leads(created_at desc) where not is_test;
create index leads_status_idx     on lp.leads(status, lead_grade);
comment on column lp.leads.need_category is 'Fixed non-health list only (C-06). No free text column exists on purpose.';

-- Dedupe rule: same phone_hash + zip within 30 days → is_duplicate_of set at intake (lp.intake_lead()).

-- ---------------------------------------------------------------------
-- 5. Consent records (append-only, C-05)
-- ---------------------------------------------------------------------
create table lp.consent_records (
  id                  uuid primary key default gen_random_uuid(),
  lead_id             uuid not null references lp.leads(id),
  kind                text not null check (kind in ('grant','revoke')),
  channels            text[] not null check (channels <@ array['call','text','email'] and cardinality(channels) > 0),
  consent_text_version_id text references lp.consent_text_versions(id),   -- required for grant
  rendered_text_sha256 text,                          -- hash of text actually rendered on the page
  recipient           text not null default 'Erekle Niniashvili / Aegis Sage'
                        check (recipient = 'Erekle Niniashvili / Aegis Sage'),
  source              text not null check (source in ('web_form','quiz','booking','verbal_recorded','stop_keyword','email_unsubscribe','agent_entry','deletion_request')),
  captured_at         timestamptz not null default now(),   -- UTC
  ip_address          inet,                                 -- PII
  user_agent          text,                                 -- PII
  page_url            text,
  checkbox_default_unchecked boolean,                       -- asserted by client, verified by acceptance test
  idempotency_key     text unique not null,
  supersedes_id       uuid references lp.consent_records(id),
  retention_until     date not null default (current_date + interval '6 years'),
  constraint grant_needs_text check (kind = 'revoke' or (consent_text_version_id is not null and rendered_text_sha256 is not null)),
  constraint web_needs_ipua check (source not in ('web_form','quiz','booking') or kind='revoke' or (ip_address is not null and user_agent is not null and page_url is not null))
);
create index consent_lead_idx on lp.consent_records(lead_id, captured_at desc);
create trigger consent_append_only before update or delete on lp.consent_records
  for each row execute function lp.block_mutation();
-- retention_until is extended by inserting a 'retention_extension' audit row + view logic,
-- never by UPDATE (see lp.consent_effective_retention view).

-- grant must hash-match an approved version
create or replace function lp.consent_hash_check() returns trigger language plpgsql as $$
declare v lp.consent_text_versions;
begin
  if new.kind = 'grant' then
    select * into v from lp.consent_text_versions where id = new.consent_text_version_id;
    if v.approved_at is null then raise exception 'consent text % not approved (G2)', v.id; end if;
    if v.sha256 <> new.rendered_text_sha256 then raise exception 'rendered consent text hash mismatch'; end if;
    if not (new.channels <@ v.channels) then raise exception 'channels exceed consent text'; end if;
  end if;
  return new;
end $$;
create trigger consent_hash_check before insert on lp.consent_records
  for each row execute function lp.consent_hash_check();

-- ---------------------------------------------------------------------
-- 6. Suppression (C-11). Append-only; EXTENDS public.sms_opt_outs.
-- ---------------------------------------------------------------------
create table lp.suppression_list (
  id          bigserial primary key,
  phone_hash  text,
  email_hash  text,
  channel     text not null check (channel in ('call','text','email','all')),
  reason      text not null check (reason in ('stop_keyword','verbal_request','unsubscribe','deletion_request','complaint','dnc_registry','wrong_number')),
  source_ref  text,
  created_at  timestamptz not null default now(),
  check (phone_hash is not null or email_hash is not null)
);
create index supp_phone_idx on lp.suppression_list(phone_hash);
create index supp_email_idx on lp.suppression_list(email_hash);
create trigger supp_append_only before update or delete on lp.suppression_list
  for each row execute function lp.block_mutation();
-- Re-opt-in after STOP = new consent grant row with source 'web_form' or 'verbal_recorded'
-- AND captured_at > suppression created_at; can_contact() enforces the ordering.

-- ---------------------------------------------------------------------
-- 7. Contact events (every touch, append-only)
-- ---------------------------------------------------------------------
create table lp.contact_events (
  id                    uuid primary key default gen_random_uuid(),
  lead_id               uuid not null references lp.leads(id),
  occurred_at           timestamptz not null default now(),
  channel               text not null check (channel in ('call','text','email','push_internal')),
  direction             text not null check (direction in ('outbound','inbound')),
  purpose               text not null check (purpose in ('auto_ack','first_attempt','retry','booking_link','reminder','review_request','referral_ask','retention','agent_alert')),
  template_id           text,                          -- creative_assets.asset_id for templates (G1)
  consent_check_result  jsonb not null,                -- output of lp.can_contact() at send time
  provider              text,
  provider_message_id   text,
  outcome               text check (outcome in ('sent','delivered','failed','blocked','answered','no_answer','busy','voicemail_none')),
  idempotency_key       text unique not null
);
create index ce_lead_idx on lp.contact_events(lead_id, occurred_at desc);
create trigger ce_append_only before update or delete on lp.contact_events
  for each row execute function lp.block_mutation();

-- ---------------------------------------------------------------------
-- 8. Calls (append-only; corrections = new row with corrects_id) C-07
-- ---------------------------------------------------------------------
create table lp.soa_records (
  id              uuid primary key default gen_random_uuid(),
  lead_id         uuid not null references lp.leads(id),
  method          text not null check (method in ('verbal_recorded','electronic','paper')),
  products_scope  text[] not null check (products_scope <@ array['MA','MAPD','PDP','DSNP','CSNP','MEDIGAP','DVH']),
  captured_at     timestamptz not null,
  sunfire_ref     text,                -- id/location of the SOA in Sunfire or FMO system
  storage_location text not null,      -- 'sunfire' | 'fmo_portal' | 'drive:contact@aegissage.com/SOA/...'
  retention_until date not null,       -- captured_at + 10y
  created_at      timestamptz not null default now()
);
create trigger soa_append_only before update or delete on lp.soa_records
  for each row execute function lp.block_mutation();

create table lp.calls (
  id                    uuid primary key default gen_random_uuid(),
  lead_id               uuid references lp.leads(id),    -- null for unmatched inbound
  line                  text not null check (line in ('public','sales')),
  direction             text not null check (direction in ('inbound','outbound')),
  started_at            timestamptz not null,
  duration_seconds      integer not null check (duration_seconds >= 0),
  connected_human       boolean not null,                -- two-way human conversation
  caller_confirmed_ab   boolean,                         -- for qualified_call
  zip_in_scope          boolean,
  recording_ref         text,                            -- opaque id; never a public URL
  recording_location    text check (recording_location in ('sunfire','twilio','none')),
  call_class            text not null check (call_class in ('triage','marketing_sales','enrollment')),
  disclaimer_stated_at_seconds integer,                  -- C-01: must be <= 60 AND before benefits for sales
  benefits_discussed_at_seconds integer,
  soa_id                uuid references lp.soa_records(id),
  retention_until       date not null,
  corrects_id           uuid references lp.calls(id),
  entered_by            text not null check (entered_by in ('agent_form','twilio_webhook','gbp_import')),
  idempotency_key       text unique not null,
  constraint sales_needs_soa  check (line = 'public' or soa_id is not null),         -- C-08
  constraint sales_disclaimer check (line = 'public' or (disclaimer_stated_at_seconds is not null
        and disclaimer_stated_at_seconds <= 60
        and (benefits_discussed_at_seconds is null or disclaimer_stated_at_seconds < benefits_discussed_at_seconds))),
  constraint sales_recorded   check (line = 'public' or recording_location = 'sunfire') -- C-07
);
create index calls_lead_idx on lp.calls(lead_id, started_at desc);
create trigger calls_append_only before update or delete on lp.calls
  for each row execute function lp.block_mutation();
create view lp.calls_current as
  select c.* from lp.calls c
  where not exists (select 1 from lp.calls x where x.corrects_id = c.id);

-- ---------------------------------------------------------------------
-- 9. Enrollments (no health data)
-- ---------------------------------------------------------------------
create table lp.enrollments (
  id               uuid primary key default gen_random_uuid(),
  lead_id          uuid not null references lp.leads(id),
  carrier          text not null,
  product_type     text not null check (product_type in ('MA','MAPD','PDP','DSNP','CSNP','MEDIGAP')),
  status           text not null check (status in ('submitted','pending','effective','cancelled','rejected')),
  application_submitted_at timestamptz,
  effective_date   date,
  chargeback_flag  boolean not null default false,
  sunfire_app_ref  text,
  retention_until  date not null,
  recorded_at      timestamptz not null default now(),
  supersedes_id    uuid references lp.enrollments(id)
);
create trigger enr_append_only before update or delete on lp.enrollments
  for each row execute function lp.block_mutation();

-- Enrollment moves lead + consent + attribution to 10-year class (C-07)
create or replace function lp.on_enrollment() returns trigger language plpgsql security definer as $$
begin
  update lp.leads set retention_class = 'enrolled',
         retention_until = greatest(retention_until, current_date + interval '10 years'),
         status = 'enrolled'
   where id = new.lead_id;
  insert into lp.audit_log(actor, action, entity, entity_id, detail)
   values ('trigger','retention_upgrade','lead',new.lead_id::text,
           jsonb_build_object('reason','enrollment','enrollment_id',new.id));
  return new;
end $$;

-- ---------------------------------------------------------------------
-- 10. Creative assets (P1 registry fields exactly) + campaigns
-- ---------------------------------------------------------------------
create table lp.creative_assets (
  asset_id         text not null,                 -- {angle_id}-{hook_id}-{format}-{length}
  version          integer not null,
  angle_id         text not null,
  concept_id       text,
  language         text not null check (language in ('en','ka','ru')),
  asset_type       text not null check (asset_type in ('video','image','page','post','email_template','sms_template','script')),
  storage_uri      text not null,                 -- supabase storage path, immutable per version
  content_sha256   text not null,
  compliance_lint_result jsonb not null,          -- linter output; must be {"pass":true} to approve
  carrier_approval text not null default 'NONE' check (carrier_approval in ('NONE','PENDING','APPROVED')),
  carrier_approval_id text,
  approved_by      text,                          -- G1 (and G4 if carrier_approval required)
  approved_at      timestamptz,
  platforms        text[] not null default '{}',
  live_dates       daterange,
  spend            numeric(10,2) not null default 0,
  impressions      bigint not null default 0,
  thumb_stop_rate  numeric(6,4),
  hold_rate        numeric(6,4),
  ctr              numeric(6,4),
  lead_submitted   integer not null default 0,
  lead_qualified   integer not null default 0,
  qualified_call   integer not null default 0,
  enrollment       integer not null default 0,
  status           text not null default 'draft' check (status in ('draft','linted','approved','live','paused','killed','retired')),
  retention_until  date not null default (current_date + interval '6 years'),
  primary key (asset_id, version),
  constraint carrier_gate check (carrier_approval <> 'APPROVED' or carrier_approval_id is not null),
  constraint approve_needs_lint check (approved_at is null or (compliance_lint_result->>'pass')::boolean),
  constraint live_needs_approval check (status not in ('live') or approved_at is not null)
);
-- Content columns are frozen after approval; metric columns stay writable by the metrics job.
create or replace function lp.asset_freeze() returns trigger language plpgsql as $$
begin
  if old.approved_at is not null and (
       new.storage_uri <> old.storage_uri or new.content_sha256 <> old.content_sha256
    or new.language <> old.language or new.carrier_approval <> old.carrier_approval
    or new.approved_at is distinct from old.approved_at) then
    raise exception 'approved asset content is immutable; create version %', old.version + 1;
  end if;
  return new;
end $$;
create trigger asset_freeze before update on lp.creative_assets
  for each row execute function lp.asset_freeze();
create trigger asset_no_delete before delete on lp.creative_assets
  for each row execute function lp.block_mutation();

create table lp.campaigns (
  id             text primary key,              -- platform campaign id
  platform       text not null check (platform in ('google_ads','meta','youtube','tiktok','nextdoor','organic','partner')),
  name           text not null,
  geo            text[] not null,
  daily_budget   numeric(10,2) not null,
  budget_approved_by text not null,             -- G3 on every increase
  budget_approved_at timestamptz not null,
  status         text not null,
  created_at     timestamptz not null default now(),
  constraint geo_scope check (geo <@ array['NJ','NY','PA'])   -- out-of-scope states impossible
);
create table lp.campaign_budget_changes (        -- append-only G3 trail
  id bigserial primary key, campaign_id text references lp.campaigns(id),
  old_budget numeric(10,2), new_budget numeric(10,2) not null,
  rule_id text, approved_by text not null, approved_at timestamptz not null default now()
);
create trigger cbc_append_only before update or delete on lp.campaign_budget_changes
  for each row execute function lp.block_mutation();

-- ---------------------------------------------------------------------
-- 11. Attribution
-- ---------------------------------------------------------------------
create table lp.attribution_touches (
  id               uuid primary key default gen_random_uuid(),
  lead_id          uuid not null references lp.leads(id),
  touched_at       timestamptz not null,
  utm_source text, utm_medium text, utm_campaign text, utm_content text, utm_term text,
  gclid text, gbraid text, wbraid text, fbclid text, ttclid text,
  landing_url      text not null,
  referrer_host    text,
  is_first_touch   boolean not null default false,
  is_last_touch    boolean not null default false,
  self_reported_source text check (self_reported_source in
     ('google','maps','facebook','instagram','youtube','tiktok','nextdoor','reddit','chatgpt','claude','perplexity','gemini','friend_family','doctor_office','library_event','other')),
  partner_code     text,
  retention_until  date not null default (current_date + interval '6 years')
);
create index attr_lead_idx on lp.attribution_touches(lead_id);

create table lp.partners (
  code        text primary key,              -- e.g. 'lib-edgewater'
  name        text not null,
  kind        text not null check (kind in ('clinic','billing_office','elder_law','library','senior_center','gym','employer','other')),
  tracked_url text not null,
  fee_terms   text not null default 'none' check (fee_terms = 'none'),   -- C-10: no fees either way
  active      boolean not null default true,
  created_at  timestamptz not null default now()
);

-- ---------------------------------------------------------------------
-- 12. Canonical events + outbox (deliverable 4)
-- ---------------------------------------------------------------------
create table lp.events (
  id              uuid primary key default gen_random_uuid(),
  name            text not null check (name in ('lead_submitted','lead_qualified','call_connected','qualified_call',
                    'soa_signed','appointment_held','application_submitted','enrollment_effective',
                    'review_received','referral_received')),
  lead_id         uuid references lp.leads(id),
  occurred_at     timestamptz not null,
  props           jsonb not null default '{}',   -- validated against event contract; no PII, no health
  is_test         boolean not null default false,
  idempotency_key text unique not null
);
create index events_name_time_idx on lp.events(name, occurred_at desc) where not is_test;
create trigger events_append_only before update or delete on lp.events
  for each row execute function lp.block_mutation();

create table lp.event_outbox (                     -- pattern copied from public.lead_sync_outbox (KEEP pattern)
  id              uuid primary key default gen_random_uuid(),
  event_id        uuid not null references lp.events(id),
  destination     text not null check (destination in ('ga4','meta_capi','google_offline','report')),
  payload         jsonb not null,                  -- stripped payload, immutable
  status          text not null default 'pending' check (status in ('pending','in_flight','delivered','failed','dead','skipped_policy')),
  attempts        integer not null default 0,
  max_attempts    integer not null default 8,
  next_attempt_at timestamptz not null default now(),
  last_error      text,
  delivered_at    timestamptz,
  unique (event_id, destination)
);

-- ---------------------------------------------------------------------
-- 13. Experiments + rules as data (deliverable 9)
-- ---------------------------------------------------------------------
create table lp.experiments (
  id          text primary key,                   -- 'EXP-100-TEST'
  hypothesis  text not null,
  start_date  date, end_date date,
  budget_cap  numeric(10,2) not null,
  status      text not null check (status in ('draft','blocked_acceptance','running','stopped','complete')),
  acceptance_test_passed_at timestamptz            -- spend blocked while null
);
create table lp.experiment_rules (
  rule_id        text primary key,                 -- T-xx from P1 (PROVISIONAL until P1 pasted)
  experiment_id  text references lp.experiments(id),
  description    text not null,
  metric_sql     text not null,                    -- name of a vetted view/function, not raw SQL from users
  comparator     text not null check (comparator in ('<','<=','>','>=','=')),
  threshold      numeric not null,
  min_sample     integer not null,                 -- E-04: rule cannot fire below this
  sample_metric  text not null,
  action         text not null check (action in ('alert','recommend_pause','recommend_kill_creative','recommend_scale','recommend_fix_ops')),
  provisional    boolean not null default true,
  active         boolean not null default true
);
create table lp.rule_evaluations (
  id bigserial primary key, rule_id text references lp.experiment_rules(rule_id),
  evaluated_at timestamptz not null default now(), metric_value numeric, sample_size integer,
  fired boolean not null, recommendation text
);
create trigger re_append_only before update or delete on lp.rule_evaluations
  for each row execute function lp.block_mutation();

-- ---------------------------------------------------------------------
-- 14. Reviews / referrals (C-09, C-10)
-- ---------------------------------------------------------------------
create table lp.reviews_requests (
  id            uuid primary key default gen_random_uuid(),
  lead_id       uuid not null references lp.leads(id),
  enrollment_id uuid references lp.enrollments(id),
  requested_at  timestamptz not null default now(),
  channel       text not null check (channel in ('email','text','in_person','call')),
  link          text not null default 'https://share.google/wyGzrjk02Ou1SpaZ6',
  incentive     text not null default 'none' check (incentive = 'none'),          -- C-09
  sentiment_filtered boolean not null default false check (sentiment_filtered = false), -- no gating
  contact_event_id uuid references lp.contact_events(id)
);

-- ---------------------------------------------------------------------
-- 15. Audit log (hash-chained, append-only) C-12
-- ---------------------------------------------------------------------
create table lp.audit_log (
  id         bigserial primary key,
  at         timestamptz not null default now(),
  actor      text not null,           -- 'agent' | 'service:intake' | 'job:router' | 'ai:report' | 'trigger'
  action     text not null,
  entity     text not null,
  entity_id  text,
  detail     jsonb not null default '{}',
  prev_hash  text,
  row_hash   text
);
create or replace function lp.audit_chain() returns trigger language plpgsql
set search_path = lp, public, extensions as $$
begin
  select row_hash into new.prev_hash from lp.audit_log order by id desc limit 1;
  new.row_hash := encode(digest(coalesce(new.prev_hash,'') || new.at::text || new.actor || new.action
                    || new.entity || coalesce(new.entity_id,'') || new.detail::text, 'sha256'),'hex');
  return new;
end $$;
create trigger audit_chain before insert on lp.audit_log for each row execute function lp.audit_chain();
create trigger audit_append_only before update or delete on lp.audit_log
  for each row execute function lp.block_mutation();

create trigger on_enrollment after insert on lp.enrollments
  for each row execute function lp.on_enrollment();

-- ---------------------------------------------------------------------
-- 16. can_contact(): every sender calls this immediately before acting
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
  if l.state not in ('NJ','NY','PA') then return jsonb_build_object('allowed',false,'reason','out_of_geo'); end if;
  select value into q from app_config where key='quiet_hours';
  local_t := (p_at at time zone 'America/New_York')::time;
  if p_channel in ('call','text') and (local_t < (q->>'start')::time or local_t >= (q->>'end')::time) then
     return jsonb_build_object('allowed',false,'reason','quiet_hours','retry_after_local',q->>'start'); end if;

  if p_purpose in ('first_attempt','retry') then
    select (value->>'max')::int into maxa from app_config where key='max_call_attempts';
    select count(*) into attempts from contact_events
     where lead_id = p_lead and channel='call' and direction='outbound' and purpose in ('first_attempt','retry');
    if attempts >= maxa then return jsonb_build_object('allowed',false,'reason','max_attempts'); end if;
  end if;

  if l.is_test then return jsonb_build_object('allowed',true,'reason','ok_test','test',true); end if;
  return jsonb_build_object('allowed',true,'reason','ok','consent_at',last_grant);
end $$;
comment on function lp.can_contact is 'Single gate for every outbound touch (C-05, C-11, C-13 G5). Result is stored verbatim in contact_events.consent_check_result.';

-- ---------------------------------------------------------------------
-- 17. Deletion requests
-- ---------------------------------------------------------------------
create table lp.deletion_requests (
  id uuid primary key default gen_random_uuid(),
  lead_id uuid references lp.leads(id),
  received_at timestamptz not null default now(),
  channel text not null,
  verified_at timestamptz,
  completed_at timestamptz,
  retained_summary jsonb       -- what was kept and the legal basis, sent to requester
);
-- lp.redact_lead(): nulls full_name, email, phone_e164 on leads (UPDATE allowed on leads only),
-- inserts suppression rows (hash only, permanent), inserts consent revoke, writes audit_log.
-- consent_records, calls, soa_records, enrollments are NOT deleted while retention_until > today.
create or replace function lp.redact_lead(p_lead uuid, p_request uuid) returns jsonb
language plpgsql security definer set search_path = lp, public, extensions as $$
declare l lp.leads; kept jsonb;
begin
  select * into l from leads where id = p_lead for update;
  insert into suppression_list(phone_hash, channel, reason, source_ref)
    values (l.phone_hash, 'all', 'deletion_request', p_request::text);
  insert into consent_records(lead_id, kind, channels, source, idempotency_key)
    values (p_lead, 'revoke', array['call','text','email'], 'deletion_request', 'del:'||p_request);
  kept := jsonb_build_object(
    'consent_records', (select count(*) from consent_records where lead_id=p_lead),
    'calls', (select count(*) from calls where lead_id=p_lead),
    'soa_records', (select count(*) from soa_records where lead_id=p_lead),
    'enrollments', (select count(*) from enrollments where lead_id=p_lead),
    'basis', 'CMS/carrier record retention (42 CFR 422.504(d), 422.2274) and Block 0 C-07; consent proof for TCPA defense');
  if l.retention_class = 'lead' and not exists (select 1 from enrollments where lead_id=p_lead) then
    update leads set full_name=null, email=null, phone_e164=null, status='redacted', redacted_at=now() where id=p_lead;
  end if;  -- enrolled clients: identity retained (enrollment record), marketing contact stopped
  insert into audit_log(actor, action, entity, entity_id, detail)
    values ('agent','redact','lead',p_lead::text, kept);
  update deletion_requests set completed_at = now(), retained_summary = kept where id = p_request;
  return kept;
end $$;

-- Retention sweeper (pg_cron daily 03:15 ET): hard-deletes rows past retention_until
-- in their own table only when no longer-lived dependent rows exist. Logs counts to audit_log.

-- ---------------------------------------------------------------------
-- 18. Masked views for AI jobs (C-12)
-- ---------------------------------------------------------------------
create view lp.v_leads_masked with (security_barrier) as
  select id, created_at, left(zip,3)||'xx' as zip3, state, part_ab, turning_65, need_category,
         language_pref, source_channel, lead_grade, fraud_score, geo_in_scope, status, is_test
  from lp.leads;
create view lp.v_daily_funnel as
  select date_trunc('day', e.occurred_at at time zone 'America/New_York')::date as day, e.name, count(*) n
  from lp.events e where not e.is_test group by 1,2;
-- Phone hash: pepper lives in Supabase Vault as secret 'phone_pepper' (same value as Vercel env PHONE_HASH_PEPPER)
create or replace function lp.hash_phone(p_e164 text) returns text
language sql stable security definer set search_path = lp, public, vault, extensions as $$
  select encode(digest((select decrypted_secret from vault.decrypted_secrets where name='phone_pepper') || p_e164,'sha256'),'hex');
$$;

-- Callback queue: A before B before C, then oldest first; excludes leads that can't be called now
create view lp.v_callback_queue as
  select l.id, l.lead_grade, l.created_at, l.need_category, left(l.zip,3)||'xx' zip3,
         (select count(*) from lp.contact_events ce where ce.lead_id=l.id and ce.channel='call'
            and ce.direction='outbound' and ce.purpose in ('first_attempt','retry')) as attempts,
         lp.can_contact(l.id,'call','retry') as gate
  from lp.leads l
  where l.status in ('new','contacting') and not l.is_test and l.is_duplicate_of is null and l.fraud_score < 50
  order by l.lead_grade, l.created_at;

-- Speed to lead (raw clock; staffed-hour adjustment applied in the report function)
create view lp.v_speed_to_lead as
  select l.id, l.created_at, l.lead_grade,
         min(ce.occurred_at) filter (where ce.channel='call' and ce.direction='outbound') - l.created_at as t_first_attempt,
         min(ce.occurred_at) filter (where ce.purpose='auto_ack') - l.created_at as t_ack
  from lp.leads l left join lp.contact_events ce on ce.lead_id = l.id
  where not l.is_test group by l.id;

grant usage on schema lp to lp_ai_reader;
grant select on lp.v_leads_masked, lp.v_daily_funnel to lp_ai_reader;

-- ---------------------------------------------------------------------
-- 19. RLS
-- ---------------------------------------------------------------------
do $$ declare t text; begin
  foreach t in array array['admins','app_config','consent_text_versions','leads','consent_records','suppression_list',
    'contact_events','soa_records','calls','enrollments','creative_assets','campaigns','campaign_budget_changes',
    'attribution_touches','partners','events','event_outbox','experiments','experiment_rules','rule_evaluations',
    'reviews_requests','audit_log','deletion_requests']
  loop
    execute format('alter table lp.%I enable row level security', t);
    execute format('alter table lp.%I force row level security', t);
    -- agent (authenticated + in lp.admins): read everything
    execute format('create policy agent_read on lp.%I for select to authenticated using (lp.is_admin())', t);
  end loop;
end $$;
-- Agent may insert only these through the admin UI (manual entries after Sunfire calls):
create policy agent_ins_calls on lp.calls for insert to authenticated with check (lp.is_admin() and entered_by='agent_form');
create policy agent_ins_soa   on lp.soa_records for insert to authenticated with check (lp.is_admin());
create policy agent_ins_enr   on lp.enrollments for insert to authenticated with check (lp.is_admin());
create policy agent_ins_supp  on lp.suppression_list for insert to authenticated with check (lp.is_admin());
create policy agent_upd_asset on lp.creative_assets for update to authenticated using (lp.is_admin()) with check (lp.is_admin());
create policy agent_upd_ctv   on lp.consent_text_versions for update to authenticated using (lp.is_admin()) with check (lp.is_admin());
-- anon: nothing. All web writes go through server routes using the service role
-- (service_role bypasses RLS by design; append-only triggers still apply to it).
revoke all on schema lp from anon;
