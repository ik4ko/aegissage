# Aegis Sage Lead Pipeline: Build Spec v1 (Prompt 2)

Owner: Erekle Niniashvili · Repo: ik4ko/aegissage · Supabase: `oofxhxsjfyuqegicczbu` · Drafted 2026-12-20
Companion file: `supabase/migrations/20261221000000_lead_pipeline_v1.sql` (parses clean; apply on a Supabase branch, production = G6)

Labels: **V** = VERIFIED (source + date) · **U** = UNVERIFIED · **B/E/A** = BENCHMARK / ESTIMATE / ASSUMPTION (E-02)

---

## 0. Conflicts and defects (Block 0 wins; listed first as required)

| ID | Conflict / defect | Resolution in this build |
|---|---|---|
| K-01 | **P1_OUTPUT missing.** The placeholder was never replaced, and no Prompt 1 output exists in past chats (only the Prompt 1 text). | Canonical event names and asset-registry fields come from the Prompt 1 text exactly. T-xx rules are stored in `lp.experiment_rules` with `provisional = true` (§9). When P1 output exists, replace the rule rows. No code changes. |
| K-02 | C-01 requires the verbal disclaimer "within the first minute". Current CMS text requires it **before any benefits are discussed** (V: eCFR §422.2267(e)(41), amended 91 FR 17583, Apr 6 2026, checked 2026-12-20). | Enforce both: `calls.sales_disclaimer` CHECK requires `disclaimer_stated_at_seconds ≤ 60` AND before `benefits_discussed_at_seconds`. The stricter rule satisfies both. |
| K-03 | C-01 asks whether SHIP is still in the disclaimer. CMS **removed SHIPs** for CY2027 (V: CMS CY2027 marketing changes deck + eCFR, 2026-12-20). | SHIP is omitted. This matches your Nov 26 site rule. The current text is stored in `app_config.tpmo_disclaimer_text`. |
| K-04 | C-07 sets 10 years for sales recordings. CMS cut marketing/sales recording retention to **6 years** (audio 3 + transcripts 3) and kept enrollment records at 10 (V: CMS deck slide 9, §422.2274(g)(2), 2026-12-20). | Block 0 is longer, so **10 years stays** for every sales_line recording. Override flag: Block 0 is stricter than CMS, not the other way round. Cost impact is in §13. |
| K-05 | C-08 says to apply the 48-hour SOA rule. CMS **eliminated the 48-hour wait** in the CY2027 final rule; an SOA is still required before the personal marketing appointment (V: Hall Render 2026-06-01; CMS deck; checked 2026-12-20). | Web callbacks can get the SOA on the same call, recorded on the Sunfire line. Keep the "ask Pinnacle/Applied General compliance" flag: an FMO or carrier may be stricter. `calls.sales_needs_soa` CHECK blocks any sales-line call row that has no SOA. |
| K-06 | C-05 lists email as a consent channel, but C-06's allowed fields don't include email. | **Decision needed.** Default in the DDL: `email` is nullable and collected only when the email box is checked. If you say no, drop the column and remove email from the consent text. |
| K-07 | The existing `public.contacts` has free-text `message` and `topic` columns, which breaks C-06 (free text can carry health data). | New intake writes `lp.leads` (no free text). PR-02 removed the `message` box; `topic` is a fixed five-choice list (not free text) and stays because `scoreLead()` reads it. The `message` column gets only `null` from now on; old rows stay under the 6-year class. |
| K-08 | The existing `public.lead_sync_outbox` sends lead PII to an **"Agent Factory CRM"** (2 rows queued). C-05 says consent is never shared. | **Pause the drain job** (`/api/internal/sync-leads`) until you confirm Agent Factory is your own system acting as your processor, named in the consent text. If it's a third party, that sync is REFUSED (C-05). |
| K-09 | Consent lives as mutable boolean columns on `contacts` (consent, consent_sms, consent_marketing). | REPLACE with append-only `lp.consent_records` + `consent_text_versions` (hash-checked). Keep the old columns read-only for history. |
| K-10 | Block 0 PA: organic only, no paid until scale rule. | `lp.campaigns.geo_scope` CHECK allows NJ/NY/PA. Paid NJ/NY-only is enforced by `app_config.geo_scope.paid` in the intake geo check and by G3 on any PA campaign. |

---

## 1. Architecture

```
TRAFFIC                                   [G1 on every ad/post/page]
 Google Search ─┐  GBP/Maps ─┐  Meta video ─┐  Organic/AI answers ─┐  Partners/QR ─┐
                └────────────┴─────────────┴─────────────────────┴──────────────┘
                                         │ utm_* + gclid/fbclid captured client-side (first-party cookie, no PII)
                                         ▼
 ┌─────────────────────── aegissage.com on VERCEL ──────────────────────────────────┐
 │ Landing / 3-Q quiz (ZIP, A+B, need_category) + TPMO disclaimer from app_config    │
 │ Consent block: unchecked checkbox, text = consent_text_versions[approved], hash   │──► GA4 (page events only, PII guard ON)
 │ tel:(551) 202-9079 sticky bar  → GA4 "tap_to_call" (intent only, never a call)    │
 └──────────────────────────────────────┬───────────────────────────────────────────┘
                                         │ POST /api/intake  (Idempotency-Key header = client UUID)
                                         ▼
 ┌──── INTAKE API (Vercel route, service role) ────────────────────────────────────────┐
 │ 1 validate (zod; reject any extra field)  2 consent row (hash check in DB)          │
 │ 3 dedupe phone_hash+zip 30d  4 fraud score  5 geo check  6 scoreLead() A/B/C       │
 │ 7 insert lead_submitted (+ lead_qualified if rules pass)  8 enqueue router job      │
 │ FALLBACK: Supabase down → write JSON to Vercel Blob `intake-spool/` (encrypted with   │
 │ an age public key) + send agent alert email; replay job drains the spool (idempotent)│
 └──────────────────────────────────────┬─────────────────────────────────────────────┘
                                         ▼
 ┌──── SUPABASE (system of record, schema lp) ────────────────────────────────────────┐
 │ leads · consent_records* · contact_events* · calls* · soa_records* · enrollments*   │
 │ events* · event_outbox · audit_log* (hash chain)   (* = append-only trigger)        │
 └───────┬──────────────────────┬───────────────────────────┬─────────────────────────┘
         ▼                      ▼                           ▼
 ROUTER (pg_cron 1 min    OUTBOX DRAIN (pg_cron 1 min)   REPORT JOB (pg_cron 07:30 ET)
 + immediate pg_net        → GA4 MP  ║TB║                 → email contact@aegissage.com
   call from intake)       → Google offline conv ║TB║      (aggregates only)
   │                       → Meta CAPI ║TB║ (§4 rules)
   ├─ t_ack: consented auto-ack email (Resend/NOTIFY path) ║TB║  ← can_contact() first
   ├─ agent push: ntfy.sh, masked payload ║TB-masked║ + "[A] URGENT" email ║TB║
   │      └─ tap → /admin/lead/:id (Supabase auth) → tel: link from agent phone
   │         (Week 2+: Twilio bridge, rings agent then lead, caller ID = public line) ║TB║
   ├─ busy/no answer → callback_queue view (score, age) → retry per cadence (can_contact each time)
   └─ after hours → booking link (only if consented) → Google Calendar (KEEP) ║TB║
                                         ▼
 PUBLIC LINE TRIAGE (551-202-9079): qualify A+B, ZIP, schedule; NO plan details (C-07)
   │  agent logs via /admin quick form → lp.calls(line='public')
   ▼
 SOA (verbal on recorded Sunfire line, or electronic) → lp.soa_records   [same-day allowed, K-05]
   ▼
 SUNFIRE RECORDED SALES LINE (never published): disclaimer ≤60s & before benefits → enroll
   │  agent logs: lp.calls(line='sales', soa_id, disclaimer_stated_at_seconds)
   ▼
 ENROLLMENT TRACKING → lp.enrollments → trigger: retention class → 10 yr
   ▼
 REVIEW (day 14) / REFERRAL (day 30): templates are G1-approved; send only after can_contact();
   same ask for every client, no incentive (C-09/C-10)     [G5 does not apply: spoken-to clients]

HUMAN GATES: G1 asset live (admin approve button) · G2 consent version approve · G3 budget change
             (campaign_budget_changes row) · G4 carrier_approval=APPROVED · G5 any outbound to an
             un-spoken lead except auto-ack · G6 production deploy (PR merge + Vercel promote)
TRUST BOUNDARIES ║TB║ (PII leaves Supabase/Vercel): Resend/email provider (email, name),
             ntfy (masked only: grade + ZIP3 + need), Twilio (phone, Week 2+), Google Calendar
             (name/email/phone if booked), GA4/Meta/Google Ads (NO PII: click ids + event names only),
             Sunfire/FMO (on the recorded call, outside this system), LLM APIs (aggregates only)
```

**KEEP / EXTEND / REPLACE (existing stack)**

| Component | Verdict | Reason |
|---|---|---|
| Vercel Next.js site + `/turning-65-bergen-county`, `/medicare-coverage-review` | KEEP | Working; forms are re-pointed to `/api/intake` |
| `scoreLead()` A/B/C | KEEP | Frozen at intake into `lp.leads.lead_grade`; inputs limited to C-06 fields + behavior |
| `public.contacts` | REPLACE (as write target) | Mutable consent + free text (K-07, K-09); kept read-only, bridged via `legacy_contact_id` |
| `public.notification_deliveries` | EXTEND | Keep for internal alert audit; client-facing sends move to `lp.contact_events` |
| `public.sms_opt_outs` | EXTEND | Backfilled into `lp.suppression_list` (hashed); the old table stays as a mirror |
| `public.lead_sync_outbox` | PAUSE → KEEP pattern | Outbox pattern is reused for `lp.event_outbox`; Agent Factory drain paused (K-08) |
| `public.quiz_responses` | KEEP | Anonymous, no PII; feeds the form-start / completion rate |
| GA4 + PII guard | KEEP | Page events only; offline conversions go server-side via the Measurement Protocol |
| Google Calendar booking via consent page | KEEP | Works at $0; `booking_status='intent'` semantics kept |
| `NOTIFY_EMAIL_FROM` email path | KEEP | Used for the agent alert, auto-ack and daily report |
| GBP, Bing Places, GSC, Bing WMT | KEEP | Read-only monitors in §8 |
| Book of Business Sheet | EXTEND (read view) | Supabase becomes the record; the sheet gets a nightly masked export for clients (§5 CRM) |
| CLAUDE.md | EXTEND | Add the "lp schema rules" section (append-only, can_contact, no free text) |

**Design principles, and how each is honored**
1. Append-only: `lp.block_mutation()` triggers on consent_records, suppression_list, contact_events, calls, soa_records, enrollments, events, audit_log, budget changes and rule evaluations. Corrections use `corrects_id` / `supersedes_id`. The audit log is hash-chained.
2. Idempotent: every write path carries `idempotency_key UNIQUE` (client UUID for forms, provider id for webhooks). Inserts use `on conflict (idempotency_key) do nothing returning id`.
3. Just-in-time consent: no sender sends directly. Every sender calls `lp.can_contact()` in the same transaction that writes the `contact_events` row, and stores the result in `consent_check_result`.
4. Least privilege: anon has no access to `lp`; the agent reads via RLS; AI jobs use the `lp_ai_reader` role with masked views only.
5. Graceful degradation: §11 runbooks. The lead is spooled if the DB is down; email is the alert fallback when push fails; nothing is sent to a lead if `can_contact()` can't run (fail closed).
6. $0 default: Supabase free, Vercel (current plan), pg_cron, ntfy.sh, GA4. Twilio is the only paid candidate, behind the PAID-TOOL TEST.

---

## 2. Agent / bot roster

| Name | Trigger | Inputs | Outputs | Tools | Runs where | PII | Gate | Fallback | Invariants | $/mo |
|---|---|---|---|---|---|---|---|---|---|---|
| Demand-capture monitor | Daily 07:00 | Google Ads/Meta spend + clicks (API or CSV), GBP calls | `campaign_metrics` rows, spend-pace alert | Google Ads API (free), Meta Marketing API (free) | Vercel cron (1/day) | none | G3 for any change | Manual CSV upload page | C-13 | 0 |
| Creative pipeline + linter | Asset upload / script draft | Script text, captions | `compliance_lint_result`, status `linted` | `lib/lint.ts` (rules §7) + Claude Code | Claude Code session + Vercel route | none | G1, G4 | Block approve if lint can't run | C-01–04, C-09 | 0 |
| Intake & scoring | POST /api/intake | Form JSON | lead, consent, events | Next.js route, Supabase service role | Vercel function | full (writes only) | none (G2 upstream) | Blob spool + alert | C-05, C-06, C-12 | 0 |
| Router / speed-to-lead | intake pg_net call + 1-min cron | new leads, staffed_hours | push, email ack, queue order | ntfy.sh, email provider | Supabase pg_cron + edge function | masked to push; full to email ack recipient only | G5 (only auto-ack exempt) | Email alert if ntfy fails; queue persists | C-05, C-11, C-13 | 0 |
| Follow-up sequencer | 1-min cron over callback queue | queue, attempts, consent | retry reminders to the **agent** (not auto-dials) | same | pg_cron | masked | G5 | none needed | C-11, C-13 | 0 |
| Call QA / summary | Agent drops a recording file locally | Sunfire export (if allowed) | transcript + script-adherence checklist stored **locally** | whisper.cpp + local checklist script | Agent's Mac, manual | full, never leaves the device | none | Manual self-score of 2 calls/week | C-07, C-12 | 0 |
| Competitor intelligence | Weekly, manual | Meta Ad Library, Google Ads Transparency (viewed by hand) | angle registry rows (structure only) | Browser + Gemini free to classify pasted structure notes | Manual + Claude | none | G1 for any adaptation | skip week | C-09 (no scraping) | 0 |
| AI-visibility monitor | Weekly Mon 06:00 | 20-question panel | `ai_visibility_checks` rows | Gemini API free tier (automated); ChatGPT/Claude/Perplexity by hand | Vercel cron + manual form | none | none | Mark week "manual only" | C-02 | 0 (A: free tier holds) |
| SEO page generator + gate | PR opened by Claude Code | .gov facts, call FAQs (de-identified), template | MDX page + gate report | Claude Code, `scripts/page-gate.ts` | Claude Code branch | none | G1 + G6 | auto `noindex` | C-01–04, C-06 | 0 |
| Measurement & alerting | 15-min cron | events, calls, rule table | `rule_evaluations`, alert email | SQL + pg_net → email | pg_cron | none | G3 for budget actions | Email alert to self on job failure | E-04, C-13 | 0 |
| Daily report writer | 07:30 ET | `v_daily_funnel`, rule results | 2-min email (§9) | SQL template; optional Gemini summary line from aggregates | pg_cron → edge function | none | none | Plain SQL table email, no AI line | C-12 | 0 |

---

## 3. Data model

DDL: `20261221000000_lead_pipeline_v1.sql`. Summary per table:

| Table | PK / key FKs / indexes | PII columns | Encryption | Retention | Deletion behavior |
|---|---|---|---|---|---|
| `leads` | id; legacy_contact_id→contacts; idx phone_hash, created_at, status | full_name, phone_e164, email | Supabase AES-256 at rest + TLS (V: Supabase security docs, U: re-check); `phone_hash` = sha256(pepper‖e164), pepper in Vercel env | 6 y; enrolled → 10 y (trigger) | `lp.redact_lead()` nulls PII if never enrolled; enrolled identity kept (enrollment record) |
| `consent_records` | id; lead_id; text version FK; UNIQUE idempotency_key | ip_address, user_agent | same | 6 y; 10 y once enrolled (view-computed) | **Survives deletion** (proof of consent, TCPA defense). Revoke row added. |
| `consent_text_versions` | id; CHECK sha256 = digest(text) | none | n/a | life of system | never deleted; frozen once approved |
| `suppression_list` | bigserial; idx phone_hash/email_hash | hashes only | n/a | permanent | **Survives deletion** by design (honoring the stop needs it) |
| `contact_events` | id; lead_id; UNIQUE idempotency_key | none direct | — | 6 y | survives until retention |
| `calls` | id; lead_id, soa_id, corrects_id | recording_ref (pointer) | recordings stay in Sunfire | public line 6 y; sales 10 y | survives until retention |
| `soa_records` | id; lead_id | none | — | 10 y | survives |
| `enrollments` | id; lead_id; supersedes_id | none (carrier, type, status only) | — | 10 y | survives |
| `creative_assets` | (asset_id, version) | none | — | 6 y | never deleted (approval proof) |
| `campaigns` / `campaign_budget_changes` | id | none | — | 6 y | survives |
| `attribution_touches` | id; lead_id | none (click ids are not PII by themselves) | — | 6 y / 10 y | redact landing_url query strings on deletion |
| `events` / `event_outbox` | id; UNIQUE idempotency_key / (event_id, destination) | none | — | 6 y | survives (no PII) |
| `experiments` / `experiment_rules` / `rule_evaluations` | id / rule_id | none | — | 6 y | — |
| `partners` | code; CHECK fee_terms='none' | partner contact name (business) | — | 6 y after inactive | — |
| `reviews_requests` | id; CHECK incentive='none', sentiment_filtered=false | none | — | 6 y | — |
| `audit_log` | bigserial; hash chain | none | — | 10 y | never |
| `deletion_requests` | id | none | — | 10 y | — |

**RLS**: FORCE RLS on every table. `authenticated` + `lp.is_admin()` = read all; insert only calls (agent_form), soa, enrollments, suppression; update only creative_assets and draft consent text. `anon` = no schema usage. `service_role` (server routes) bypasses RLS, but append-only triggers still apply to it. `lp_ai_reader` = `v_leads_masked`, `v_daily_funnel` only.

**Constraint-level enforcement** (all in the DDL): `need_category` enum CHECK; no free-text column on leads; `recipient` CHECK fixed to "Erekle Niniashvili / Aegis Sage"; the consent grant must hash-match an **approved** text version (trigger); `sales_needs_soa`, `sales_disclaimer`, `sales_recorded` CHECKs on calls; `carrier_gate`, `approve_needs_lint`, `live_needs_approval` on assets; `geo_scope` on campaigns; `fee_terms='none'` on partners; `incentive='none'` on reviews; `lp.can_contact(lead, channel, purpose)` is the single send gate.

**Backfill (PR-03)**: for each `public.contacts` row, create `lp.leads` with `legacy_contact_id`. Consent is backfilled as `source='agent_entry'` with `consent_text_version_id = 'legacy-' || contacts.consent_text_version`, inserted as an approved version marked `legacy` (text unknown means hash = hash of the stored version tag, flagged in audit_log). Legacy leads are **not** eligible for text (no 10DLC-grade consent proof).

---

## 4. Event contract

Common envelope (all events):
```json
{ "$id":"lp.event.v1", "type":"object", "additionalProperties":false,
  "required":["name","event_id","occurred_at","idempotency_key","is_test"],
  "properties":{
    "name":{"enum":["lead_submitted","lead_qualified","call_connected","qualified_call","soa_signed",
            "appointment_held","application_submitted","enrollment_effective","review_received","referral_received"]},
    "event_id":{"type":"string","format":"uuid"},
    "lead_id":{"type":["string","null"],"format":"uuid"},
    "occurred_at":{"type":"string","format":"date-time"},
    "idempotency_key":{"type":"string"},
    "is_test":{"type":"boolean"},
    "props":{"type":"object"} } }
```

| Event | Producer | `props` (allow-list) | Idempotency key | Destinations | Stripped before leaving |
|---|---|---|---|---|---|
| lead_submitted | intake API | state, zip3, grade, source_channel, utm_campaign, utm_content, language, turning_65 | `ls:{form_uuid}` | Supabase; GA4 MP as `generate_lead` (no params beyond source/campaign); Google offline import as "Lead" (gclid only) | name, phone, email, ZIP5, part_ab, need_category, ip, ua |
| lead_qualified | intake API (rules: A+B=yes, geo, not dup, fraud<50) | same + `qual_rule_version` | `lq:{lead_id}` | Supabase; Google offline (gclid) | same |
| call_connected | agent form / Twilio webhook | line, direction, duration_bucket (60–300, 300+) | `cc:{call_id}` | Supabase only | everything except bucket |
| qualified_call | DB trigger on calls (connected ≥60s AND caller_confirmed_ab AND zip_in_scope) | line, source_channel | `qc:{call_id}` | Supabase; Google offline "Qualified call" (gclid if any); Meta CAPI custom event `qualified_call` **only if** §5 Meta checks pass | all lead fields |
| soa_signed | agent form | method | `soa:{soa_id}` | Supabase only | products_scope (plan-type data stays home) |
| appointment_held | agent form | mode (phone/video/in_person) | `ah:{lead_id}:{date}` | Supabase only | — |
| application_submitted | agent form | product_type_group (MA_PD / PDP / MEDIGAP) | `as:{enrollment_id}` | Supabase; Google offline (gclid, value = ASSUMPTION placeholder 0) | carrier, plan |
| enrollment_effective | agent form (carrier-confirmed) | product_type_group | `ee:{enrollment_id}` | Supabase only | carrier, plan, dates |
| review_received | agent form / GBP poll | platform | `rr:{platform}:{review_id}` | Supabase | reviewer name |
| referral_received | agent form | partner_code or 'client' | `rf:{new_lead_id}` | Supabase | names |

**Platform rules (E-01)**
- GA4: no PII in params; the PII guard stays on. **V** (your existing guard; Google's no-PII policy is long-standing, U for wording).
- Google Ads offline conversions: GCLID-only upload, **no enhanced conversions** (no hashed email/phone) until Google's health/insurance personalized-ads policy is checked for Medicare. **U.** Validate: read the Google Ads "Personalized advertising: health" and "Healthcare and medicines / insurance" pages before PR-12.
  - **Checked Dec 30 2026 (A-7):** stays GCLID-only, permanently unless Google's rules change. PR-12 sends it through the Data Manager API (`events:ingest`), switched on by the agent at `/admin/conversions`.
- Meta: health insurance is reported to fall under the **Financial Products and Services special ad category**, and Meta's health and wellness data restrictions can block Lead/Purchase optimization (**U, secondary source**: Media Logic / CustomerLabs, 2026). Before any CAPI: open Events Manager → Settings → Data restrictions on the aegissage.com dataset, record the category, and send only events the dataset accepts. No hashed contact data to Meta.
- **REFUSED: renaming standard events to coded custom names so Meta can't tell they are leads** (a recommendation that circulates; Search Engine Land) — C-09 policy evasion. Substitute: accept the restriction, optimize Meta to allowed upper-funnel events, and judge Meta on Supabase `qualified_call` by campaign (UTM), not in-platform.

**Retry / dead-letter**: outbox drain every minute; backoff 1, 2, 4, 8, 16, 32, 64, 128 min (max_attempts 8), then `dead` + one alert email per destination per day (dedupe_key pattern from `notification_deliveries`). Platform 4xx validation errors → `dead` right away (don't retry bad payloads). `skipped_policy` when a destination is disabled in config. Replay = reset `status='pending'` on dead rows (payload immutable, idempotent at platform via `transaction_id`/order_id = event_id).

---

## 5. Integrations

| Integration | Choice | Auth | Webhook reliability | Rate limits | Cost | Fallback |
|---|---|---|---|---|---|---|
| Meta lead capture | **On-site form (landing page), not Lead Ads.** Reason: consent text hash, unchecked box, TPMO disclaimer and C-06 field control all live on our page; Lead Ads put PII in Meta first and the consent record would rest on Meta's form rendering. | — | n/a | — | $0 | — |
| Meta CAPI | Server events from `event_outbox`, only after the dataset category check (§4) | System user token in Vercel env | n/a (outbound) | Generous (U) | $0 | `skipped_policy` |
| Google Ads | Call assets with Google forwarding number on ads only; offline conversion import (GCLID) via the Data Manager API (PR-12) or CSV upload in UI | Service account (or OAuth refresh token) with the `datamanager` scope, added as a user of the Google Ads account; Google's setup guide names no developer token | n/a | — | $0 | Daily CSV upload by hand (2 min) |
| Google Business Profile | Read calls/messages/reviews via Business Profile Performance API (U: access approval needed) or weekly manual entry | OAuth (contact@aegissage.com) | n/a | — | $0 | Weekly manual numbers in admin |
| YouTube/TikTok/IG/FB/Nextdoor publishing | **Manual publish** after G1; the scheduler only reminds | — | — | — | $0 | — (APIs need app review/paid tools; not worth it at this volume) |
| Call handling | See comparison below | | | | | |
| Transcription | Local whisper.cpp on your Mac, transcripts kept local | — | — | — | $0 | Manual QA |
| Calendar booking | **KEEP** Google Calendar flow | — | — | — | $0 | tel: CTA |
| CRM | **Supabase-native + /admin pages + nightly masked Sheet export** (see below) | Supabase auth (magic link + TOTP) | — | — | $0 | Sheet export = read copy |
| Email | KEEP NOTIFY_EMAIL_FROM path (provider per current env; U which one, check `lib/notify`) | API key env | Provider webhooks for bounce → `suppression_list`, verify signature (Svix-style HMAC if Resend, U) | provider plan | $0 tier (A) | Gmail SMTP from contact@ for the agent alert only |
| SMS | **Not in the MVP funnel.** Requires A2P 10DLC brand + campaign registration (**U**: typically 1–3 weeks, fees ~$4 brand + ~$15 campaign vetting + monthly campaign fee; check Twilio's current page). Blocking if SMS ack is wanted. | — | Twilio signature (X-Twilio-Signature HMAC-SHA1) + MessageSid idempotency | — | ~$2–10/mo (E) | Email ack + on-page confirmation |

**Call handling: 3 options** (prices **U**, check vendor pages before buying)

| | Google Voice (if the public line is GV) | Twilio (programmable) | OpenPhone/Quo-class |
|---|---|---|---|
| Cost | $0 personal / ~$10+ Workspace | ~$1.15/mo number + ~$0.014/min (E) | ~$15–23/user/mo |
| Recording | manual, not reliable for compliance | API-controlled, per call | built-in |
| Call bridge (ring agent, then lead) | no | yes (`<Dial>` from an agent leg) | partial (click-to-call app) |
| SMS consent features | none | opt-out keywords handled, 10DLC | 10DLC, opt-out |
| API | none | full | limited |
| Verdict | MVP: keep the public line as-is; the agent dials from his own phone via tel: | **Week 2+ candidate** if p90 t_first_attempt misses the SLA. PAID-TOOL TEST: $5/mo ÷ extra qualified calls/mo must be < 25% of max CPQC (P1 value pending) | Rejected: fails $0 default with no capability the bridge needs |

Sunfire stays the only sales line. **REFUSED: publishing the Sunfire number or routing ad calls straight to it** (SALES_LINE rule + C-07). Substitute: ads → public line / form → triage → SOA → move to Sunfire.

**CRM comparison**: (1) Supabase-native + admin pages: system of record, append-only, RLS, $0. (2) Free CRM (HubSpot free): PII to a third party, no append-only, consent model mismatch. (3) Book of Business Sheet sync as the record: no constraints, no audit. **Pick 1.** Migration: one-time import of the Sheet's clients into `lp.leads` + `lp.enrollments` (status from the sheet, `source_channel='legacy_book'`); the Sheet becomes a nightly export (name, status, next step; no consent rows), written by a Vercel cron using a service account with access to that one Sheet.

---

## 6. Speed-to-lead engine

**SLAs** (staffed hours from `app_config.staffed_hours`; the clock pauses outside them)
- `t_ack` = form submit → consented auto-ack sent. Target **< 10 s, 24/7**. Email only (SMS after 10DLC). Without email consent, the on-page confirmation shows the callback time; no message is sent.
- `t_first_attempt` = submit → first outbound call `contact_events` row (agent tapped call in /admin). Target **p50 < 60 s, p90 < 5 min** in staffed hours (A: P1 target is < 60 s; p90 allows for being on another call).

**Mechanism (solo agent)**
1. Intake commits → `pg_net` POST to the router edge function (no cron wait).
2. Router: `can_contact(lead,'push_internal')` → ntfy push to the topic on your phone: `A · 07020 · plan_ending · 0:00` (no name or phone in push) + `[A] URGENT` email (existing). Tap → `/admin/lead/:id` (session already signed in on the phone) → big **Call** button → `tel:` → logs `contact_events(purpose='first_attempt')` with the `can_contact('call')` result **before** opening the dialer. If not allowed, the button is disabled with the reason.
3. Ordering: A before B before C, then age. One push per lead; repeat push at +3 min if no attempt (A only).
4. **Agent on a call when an A lead arrives**: push still fires (silent if DND); the lead sits at the top of `v_callback_queue`. If consented to email, the auto-ack already told them "Erekle will call you within X minutes during office hours; or pick a time: [booking link]". No auto-dial, no bot call.
5. **Busy / no answer**: agent taps outcome (no_answer / busy / voicemail). Cadence from `app_config.max_call_attempts`: attempt 2 at +2 h, attempt 3 at +24 h, each gated by `can_contact` (quiet hours 8am–9pm ET, consent, suppression). Leave a voicemail only with name + "returning your request" + public number (no plan talk, C-07).
6. **After 3 failed attempts** → status `unreachable`; one consented email with the booking link; then stop. No further outbound unless the lead re-engages (new consent grant).
7. **After hours**: auto-ack (if email consented) with booking link + "next business morning"; lead queued for 9:00 ET; first push at 08:55.

**Twilio bridge (Week 2+, only if the SLA misses)**: `/api/bridge` creates a call to the agent's cell; on answer, `<Dial callerId="+15512029079">lead</Dial>`. Caller ID verification of the public number required. Triage only; not recorded by default (C-07: no plan talk on this line).

**Metrics + alerts** (`v_speed_to_lead`, staffed-hour clock): p50/p90 t_first_attempt, missed-call rate (inbound public-line calls not answered or returned within 15 staffed min ÷ inbound calls), abandon rate (leads `unreachable` ÷ leads). Alerts: p90 > 5 min on ≥ 5 leads (T-05p); missed-call rate > 20% (T-03p, from the Prompt 1 text: "fix ops, not ads"); any A lead > 15 staffed min without an attempt → immediate email.

---

## 7. Content + creative pipeline

```
Ad Library / Transparency Center (viewed by hand, no scraping)
  → angle registry rows (structure only: hook type, angle, format, active days, CTA type)
  → script draft (Claude) → LINTER → recording checklist → agent records (batched)
  → AI rough edit / captions / thumbnails (CapCut free or similar, U) → upload to storage
    `assets/{asset_id}/v{n}/…` (immutable path, sha256 stored)
  → /admin/assets approve (G1; G4 if carrier_approval needed) → manual publish
  → metrics pullback 24h/72h/7d into creative_assets → next-batch ranking
```

**Linter rule set (`lib/lint.ts`, versioned; FAIL blocks approval)**

| Rule | Type | Pattern / check | Invariant |
|---|---|---|---|
| L-01 free misuse | regex, case-insens. | `\bfree\b` within 6 words of `(plan|premium|benefit|dental|vision|hearing|coverage|card|giveback|money|grocer|OTC)` | C-02 |
| L-02 superlatives | phrase list | `best plan`, `#1 plan`, `top-rated plan`, `cheapest plan`, `guaranteed`, `you qualify`, `you're eligible for` | C-02 |
| L-03 false urgency | phrase list | `act now`, `last chance`, `don't miss out`, `expires today`, `limited time`; ALLOW only with a date matching `app_config.enrollment_windows` | C-02 |
| L-04 invented numbers | detector | any `$` amount or `%` not followed by a `[src: *.gov]` citation tag | C-02, C-03 |
| L-05 carrier names | dictionary | Aetna, Clover, Humana, UnitedHealthcare, UHC, Wellpoint, Healthfirst, MetroPlus, Emblem, Jefferson, Devoted, Anthem, Cigna, Wellcare, Horizon, Braven → FAIL unless `carrier_approval='APPROVED'` + id | C-03 |
| L-06 benefit amounts | regex | `\$\d+` near `(giveback|OTC|food|grocery|dental|flex)` → FAIL unless APPROVED | C-03 |
| L-07 benefit framing | required phrase | if giveback/dental/OTC/SNP mentioned → must contain "may be available depending on plan and eligibility" | C-03 |
| L-08 government implication | phrase list + image tag | `Medicare hotline`, `Medicare center`, `Medicare department`, `official Medicare`, `government program update`, `CMS approved`; image tags `medicare_card`, `cms_logo`, `hhs_logo` (set at upload checklist) | C-04 |
| L-09 disclaimer present | structural | ads/pages/emails: TPMO disclaimer string from `app_config` (with correct area counts or "do not offer every plan" version) present | C-01 |
| L-10 sales number leak | regex | any phone number ≠ `(551) 202-9079` | SALES_LINE |
| L-11 review incentive | phrase list | `gift card for a review`, `review and get`, `in exchange for a review` | C-09, C-10 |
| L-12 health capture | form scan | any input named/labelled condition, medication, diagnosis, DOB, SSN, Medicare number, free textarea | C-06 |
| L-13 SHIP mention | phrase | `SHIP`, `State Health Insurance Assistance`, `HIICAP`, `PA MEDI` outside the CMS disclaimer | site rule + K-03 |

**Recording checklist** (asset upload form, every item a checkbox stored in `compliance_lint_result.checklist`): real agent on camera, real voice; no Medicare card or logos in frame; caption ≥ 48px equivalent, ≤ 7 words; CTA is the public number or "request a callback"; disclaimer on-screen end card from config; language matches the `language` field; Georgian/Russian reviewed by a fluent human (you for KA; named reviewer for RU).

---

## 8. SEO + AI-visibility system

**Generator** (`scripts/gen-page.ts`, Claude Code on a branch)
- Page types: town × intent (Edgewater, Fort Lee, Cliffside Park, Hackensack…; turning 65 / plan ending / coverage review), county pages, KA/RU language pages. NJ+NY ≥ 80% of pages (enforced by gate: share of published pages by state).
- Data: facts only from medicare.gov, cms.gov, ssa.gov, va.gov, state .gov; each fact carries `source_url` + `review_date` frontmatter (existing contract).
- Required blocks: author + reviewer (Erekle Niniashvili, NPN), `review_date`, `source_url`, TPMO disclaimer resolved by `area_key` → counts from `app_config.tpmo_counts`; **if no recount exists for the area, the page uses the "We do not offer every plan available in your area" version without numbers** (wording to confirm with Pinnacle, existing open item).
- Schema: InsuranceAgency + Person on every page; FAQPage only where Q&A is visible on the page.
- Uniqueness: ≥ 40% of body tokens not shared with any sibling page (5-gram shingle Jaccard), ≥ 2 local .gov facts, ≥ 3 FAQs from real triage calls (de-identified, written by you). **ASSUMPTION**: 40% is a house threshold, not a Google number. Validate by indexation rate of the first 10 pages at 14 days (target ≥ 70% indexed).
- Internal links: county hub ↔ towns; each town links to 2 nearest towns + the intent page; no orphan pages.
- Cap: **≤ 5 new pages/week**. Gate failure → `noindex` + excluded from the sitemap automatically.

**Monitors (weekly, stored in `ai_visibility_checks`, `seo_page_metrics`)**: GSC indexation / queries / CTR by page type (read via the Search Console API with OAuth, $0); Bing WMT; GA4 AI-referrer channel group (chatgpt.com, perplexity.ai, claude.ai, gemini.google.com, copilot.microsoft.com); Gemini free-tier automated 20-question panel; manual ChatGPT/Claude (fresh account, memory off)/Perplexity entry form. Trend alert: cited-in-answers count down ≥ 3 week over week, or indexed pages down ≥ 10%.

---

## 9. $100 test experiment framework

**Pre-launch acceptance test** (`scripts/e2e-synthetic.ts`; `experiments.acceptance_test_passed_at` must be set before any campaign status = ENABLED; spend is blocked by G3 checklist + this column)

| Step | Assertion |
|---|---|
| 1 form | POST with `is_test=true`, test phone +1555… (fictional range), consent checked → 200 |
| 2 consent | 1 `consent_records` row; hash = approved version; ip/ua/url present |
| 3 checkbox | Playwright: consent box unchecked on load |
| 4 disclaimer | Page HTML contains the config disclaimer with the correct area counts |
| 5 score | `lead_grade` set; `lead_submitted` + `lead_qualified` events exist |
| 6 alert | ntfy push received (topic poll) + `[A] URGENT` email logged in `notification_deliveries` within 10 s |
| 7 call | `/admin` Call tap writes `contact_events` with `consent_check_result.allowed = true` |
| 8 quiet hours | `can_contact` at 22:00 ET returns `quiet_hours` |
| 9 suppression | Insert suppression → `can_contact` returns `suppressed` |
| 10 outbox | GA4 MP debug endpoint returns valid; Google offline row built with a test gclid, **not uploaded** |
| 11 report | Next report excludes the test lead (count unchanged) |
| 12 append-only | `update lp.consent_records …` raises P0001 |

**Rules as data (PROVISIONAL until P1 output; `provisional=true`)**

| rule_id | IF | min sample | THEN (never auto-budget) |
|---|---|---|---|
| T-01p | creative spend ≥ $25 AND lead_qualified = 0 | spend $25 | recommend_kill_creative |
| T-02p | lead_qualified ÷ lead_submitted < 40% | ≥ 10 leads | recommend_pause (traffic quality) |
| T-03p | missed-call rate > 20% | ≥ 5 inbound calls | recommend_fix_ops (pause ads) |
| T-04p | fraud-flagged share > 25% | ≥ 8 leads | alert + recommend_pause |
| T-05p | p90 t_first_attempt > 5 min | ≥ 5 leads | recommend_fix_ops |
| T-06p | out-of-geo leads > 20% | ≥ 10 leads | alert (geo settings) |
| T-07p | CPQC ≤ P1 max CPQC | ≥ 5 qualified_call | recommend_scale (G3 decides) |
| T-08p | CTR or form-start rate beats benchmark by ≥ 30% | ≥ 1,000 impressions / ≥ 100 visits | recommend_scale (leading indicator) |

E-04: no CPC benchmark is given here (E-03); the test itself produces the real CPC. At any plausible Medicare CPC, $100 buys a few dozen clicks at most, so expect single-digit leads. The test proves pipeline integrity and SLA, not channel economics. No scale decision below 5 qualified_call on one channel.

**Daily 2-minute report**: 07:30 ET to contact@aegissage.com. Subject: `Aegis daily · {date} · {qualified_call} QC · {action}`

```
YESTERDAY (staffed hours)        | 10-DAY TEST TO DATE
Spend           $9.84            | $41.20 / $100
Leads (submitted / qualified)    4 / 2   (50%)   | 13 / 7
Qualified calls (QC)             1       | 3
CPQC                             $9.84   | $13.73   [n<5: not decision-grade]
t_first_attempt p50 / p90        0:48 / 4:10     | p90 SLA 5:00 ✓
Missed calls                     0 of 3  | 1 of 11 (9%)
Tap-to-call taps (intent only)   6       | 22      ← not calls
Connected calls (≥60s)           3       | 11
Top creative     A03-H2-vid-45-v1  2 LQ  | Bottom  A07-H1-vid-30-v1  $14, 0 LQ
Rules fired      T-01p on A07-H1 → kill recommended
ACTION           Pause A07-H1 (G1 toggle). No budget change.
```
(Numbers above are layout filler, not data.) Test leads and China traffic are excluded (your report rule).

---

## 10. Build order

**MVP: 7 days** (≈ 3–4 h/day of Claude Code + ~30 min/day of your review; $0)

| Day | PR | Ships | Why critical | Acceptance |
|---|---|---|---|---|
| 1 | PR-01 | Migration on a Supabase branch; types generated; CLAUDE.md lp rules | Everything writes here | 12 append-only/CHECK unit tests pass (pgTAP or SQL script) |
| 1 | PR-02 | Remove the free-text `message` box from consumer lead forms (K-07). Agent Factory drain stays ON (K-08 resolved Dec 20 2026: Erekle's own CRM). `topic` stays: it is a fixed list, not free text, and feeds the protected `scoreLead()` | Stops C-06 exposure now | Form HTML has no textarea; a stale `message` is dropped by zod and never stored, emailed or synced |
| 2 | PR-03 | Consent text v1 (EN) in `consent_text_versions`; G2 approve page; backfill contacts + sms_opt_outs | Consent before intake | Approve → hash frozen; edit after approve fails |
| 2–3 | PR-04 | `/api/intake`: zod, consent row, dedupe, fraud (honeypot, <4s, velocity, IP/ZIP state mismatch), geo, scoreLead, events, Blob spool fallback | Core path | Synthetic steps 1–5 green; spool replay idempotent |
| 3 | PR-05 | Disclaimer + counts read from `app_config` on all pages/forms | C-01 | Step 4 green; no hard-coded counts (grep) |
| 4 | PR-06 | Router edge function + ntfy push + email ack + `/admin/lead/:id` with Call button + `can_contact` | Speed-to-lead | Steps 6–9 green |
| 5 | PR-07 | Agent quick forms: calls (public/sales), SOA, enrollment; qualified_call trigger | Events past the form | sales call without SOA rejected; QC event fires |
| 6 | PR-08 | Outbox → GA4 MP; Google offline CSV builder; rules table + evaluator; daily report | Measurement | Step 10–11 green; report email received |
| 7 | PR-09 | `scripts/e2e-synthetic.ts` + `acceptance_test_passed_at`; runbook docs | **Spend gate** | All 12 steps green on preview, then G6 merge |

**Weeks 2–4 hardening**: PR-10 nightly encrypted backup (pg_dump → age → GitHub Actions artifact, 30-day keep) + restore drill · PR-11 creative registry UI + linter · PR-12 Google Ads offline upload via the Data Manager API (policy check done Dec 30 2026; the Google Ads API upload is closed to new integrations since Jun 15 2026) · PR-13 Meta CAPI (`qualified_call` only, fbc only, action_source phone_call; sends nothing until the agent records the dataset category check on /admin/conversions) · PR-14 SEO generator + gate + sitemap noindex · PR-15 AI-visibility tables + Gemini runner · PR-16 retention sweeper + deletion request admin flow · PR-17 Book of Business import + nightly Sheet export · PR-18 Twilio bridge (only if T-05p fired) · PR-19 KA/RU consent + disclaimer versions (human-reviewed, G2) · PR-20 audit-log chain verifier job.

Every PR: branch → preview deploy → acceptance listed above → you approve → merge (G6). Claude Code never runs `supabase db push` against production.

---

## 11. Runbooks

**R-1 Ad disapproved / account restricted.** Stop: pause the campaign. Pull: `select * from lp.creative_assets where asset_id = :id order by version;` (lint result, approver, approval time), the live landing page HTML snapshot (storage). Fix: compare the cited policy to the asset; edit → new version → lint → G1 → appeal with the corrected asset. Never create a new account to get around a restriction (C-09).

**R-2 Lead spike beyond capacity.** Trigger: > 4 un-attempted A/B leads in queue during staffed hours. Stop: pause paid campaigns (G3 not needed to reduce). Auto-ack already offers booking. Pull `select * from lp.v_callback_queue;` Work A first. Resume only when the queue < 2.

**R-3 Phone unanswered / router failure.** Signal: no `contact_events(push_internal)` within 60 s of a `lead_submitted` (watchdog job) or ntfy 5xx. Fallback is automatic: email alert. Check `select * from net._http_response order by created desc limit 20;` and edge function logs. Missed public-line calls: return within 15 staffed min from the public line.

**R-4 Webhook outage / data loss suspicion.** Compare counts: GA4 `generate_lead` vs `lp.events lead_submitted` by day; Blob `intake-spool/` object count vs leads with `source='spool_replay'`. Replay: run the spool drain (idempotent). Outbox: `select destination, status, count(*) from lp.event_outbox group by 1,2;` → reset dead rows after fixing.

**R-5 Consent dispute / STOP not honored.** Produce within 1 hour:
```sql
select * from lp.leads where phone_hash = lp.hash_phone(:e164);
select c.*, v.rendered_text, v.sha256 from lp.consent_records c
  left join lp.consent_text_versions v on v.id = c.consent_text_version_id where c.lead_id = :id order by captured_at;
select * from lp.contact_events where lead_id = :id order by occurred_at;   -- includes consent_check_result per touch
select * from lp.suppression_list where phone_hash = lp.hash_phone(:e164);
select * from lp.calls where lead_id = :id;   -- recording_ref → pull from Sunfire
select * from lp.audit_log where entity_id = :id::text order by id;
```
If any touch happened after suppression: stop all sends (disable router), insert suppression `channel='all'`, document the cause in audit_log, notify Pinnacle compliance.

**R-6 Carrier / FMO / CMS complaint (incl. CTM).** Timeline package: R-5 queries + `soa_records`, `enrollments`, the sales-call recording from Sunfire, the asset(s) the person saw (`attribution_touches.utm_content` → `creative_assets` version), and the disclaimer timestamp from `calls`. Export as PDF + CSV to a dated folder. You write the narrative; nothing is sent without your review.

**R-7 Data deletion request.** Verify identity by callback to the number on file. Run `select lp.redact_lead(:lead, :request);`. Deleted: name, email, phone on never-enrolled leads; attribution query strings. **Retained, with the reason in the reply**: consent records (proof of permission, 6 y), suppression hash (so we never contact them again), calls/SOA/enrollment records (CMS/carrier retention, 10 y). Reply template states both lists.

**R-8 Bot / fraud traffic.** Signal: T-04p, or ≥ 5 submits from one /24 in 10 min. Stop: Vercel firewall rule on the range (G6 not needed for a block rule; log it), pause the campaign if ad-sourced. Pull `select fraud_flags, count(*) from lp.leads where created_at > now()-interval '1 day' group by 1;`. Report invalid clicks to Google Ads. Never contact flagged leads by auto-ack (router skips fraud_score ≥ 50).

---

## 12. Security + compliance checklist

- [ ] Consent text versions: drafted → G2 approve in /admin (stores approver + time + sha256) → frozen. KA/RU versions only after fluent review.
- [ ] Recording notice: Sunfire script handles it. Disclaimer within 60 s and before benefits; logged per sales call.
- [ ] Retention by record type = `app_config.retention_years`; sweeper job dry-runs weekly and deletes monthly; counts in audit_log.
- [ ] Deletion procedure = R-7.
- [ ] RLS review monthly: `select * from pg_policies where schemaname='lp';` + Supabase advisors (`get_advisors security`).
- [ ] Secrets in Vercel env only: SUPABASE_SERVICE_ROLE_KEY, PHONE_HASH_PEPPER, NTFY_TOPIC (long random), CRON_SECRET, email API key, GA4 API secret, age public key. Rotate quarterly and on any laptop loss. Never in Git (pre-commit secret scan).
- [ ] Admin auth: Supabase magic link + TOTP; `lp.admins` holds one user id.
- [ ] Backups: Supabase free tier has no self-serve PITR (**U**: check the plan page); PR-10 nightly encrypted dump (`.github/workflows/lp-backup.yml`, restore-checked every night); **restore test monthly** with `scripts/lp-backup/restore-drill.sh` (local throwaway Postgres by default, so $0).
- [ ] Audit log: chain verifier daily; you review `audit_log` weekly (5 min: approvals, budget, redactions).
- [ ] LLM rules: no raw PII in prompts to any LLM; AI jobs read `lp_ai_reader` views only; call audio and transcripts never leave your Mac.
- [ ] Vendor / PII map: email provider (name, email), ntfy (grade + ZIP3 + need, no identity), Google Calendar (what the booker types), Twilio (phone, only if PR-18), GA4/Google Ads/Meta (click ids + event names only), Sunfire/FMO (on the recorded call), Vercel/Supabase (all, as processors).

---

## 13. Cost table, assumption register, self-audit

**Monthly cost** (E unless marked)

| Component | Test scale | 5× scale | Note |
|---|---|---|---|
| Supabase | $0 | $0 → $25 if DB > 500 MB or backups needed (U limits) | Recording files stay in Sunfire, so DB stays small |
| Vercel | current plan | current plan | Cron frequency handled by pg_cron |
| pg_cron / pg_net / ntfy.sh | $0 | $0 | |
| Email provider | $0 tier | $0 tier (A: < 3k/mo) | |
| Twilio (optional, PR-18) | $0 | ~$5–8 | Only if T-05p fires and it passes the PAID-TOOL TEST |
| SMS 10DLC (optional) | $0 | ~$15 one-time + ~$2–10/mo (U) | Not in MVP |
| Sunfire storage of 10-y recordings | existing | existing | K-04 override; ask Sunfire whether 10 y is retained by default (A) |
| Ad spend | $100 test (G3) | per scale rule | |
| **Total software** | **$0** | **$0–$45** | |

**Assumption / UNVERIFIED register**

| # | Item | Status | Validate within 14 days by |
|---|---|---|---|
| A-1 | Prompt 1 T-xx thresholds and max CPQC | ASSUMPTION (provisional) | Run Prompt 1; replace rule rows |
| A-2 | Agent Factory CRM identity (K-08) | RESOLVED Dec 20 2026 | Agent Factory is Erekle's own CRM project (docs/crm-bridge.md). Sync stays ON; it is his own processor, not a third party. |
| A-3 | Email allowed as a field (K-06) | Decision | You choose |
| A-4 | Pinnacle/carrier SOA policy vs CMS 48-h removal | U | Email Pinnacle compliance |
| A-5 | "No counts" disclaimer version for unrecounted areas | U | Pinnacle reply (open item) |
| A-6 | Meta insurance = Financial Products SAC; dataset restriction level | U (secondary) | Events Manager → Data restrictions screenshot; recorded as `app_config.measurement.meta_capi.dataset_check` (PR-13), which gates every send |
| A-7 | Google health/insurance rules for enhanced conversions | CHECKED Dec 30 2026 | Customer data policies: health/medical information is a sensitive category, not allowed for enhanced conversions; personalized ads: Customer Match not supported for health. Insurance/Medicare not named either way, so treated as health. Decision: GCLID-only upload (PR-12), enhanced conversions and Customer Match stay off. New offline integrations must use the Data Manager API since Jun 15 2026, so PR-12 uses it, not the Google Ads API. |
| A-8 | 10DLC timeline + fees | U | Twilio pricing page |
| A-9 | Supabase free-tier limits, backups, encryption detail | U | Supabase pricing + security docs |
| A-10 | Sunfire recording export + retention length | U | Ask Sunfire support |
| A-11 | Email provider identity + webhook signing | U | Read `lib/notify` in repo |
| A-12 | p90 5-min SLA achievable solo | ASSUMPTION | Measure first 10 leads |
| A-13 | 40% uniqueness threshold | ASSUMPTION | Indexation rate at 14 days |
| A-14 | Gemini free tier stays $0 for 20 q/week | ASSUMPTION | Billing page after week 1 |
| V-1 | TPMO text (SHIP removed) + verbal before benefits | VERIFIED eCFR §422.2267(e)(41), 2026-12-20 | — |
| V-2 | 48-h SOA wait eliminated, SOA still required | VERIFIED (Hall Render 2026-06-01, CMS deck), 2026-12-20 | — |
| V-3 | Marketing/sales recordings 6 y; enrollment 10 y | VERIFIED CMS CY2027 deck, 2026-12-20 | — |
| V-4 | TPMO-to-TPMO data-sharing consent requirement upheld | VERIFIED Fierce Healthcare on N.D. Tex. ruling, checked 2026-12-20 | — |
| V-5 | Nominal value $15/item, $75/yr aggregate | VERIFIED OIG policy statement Dec 7 2016, checked 2026-12-20; confirm CMS MCMG still references it | — |

**Invariant trace**

| ID | Enforced by |
|---|---|
| C-01 | `app_config.tpmo_counts` + `tpmo_disclaimer_text`; linter L-09; acceptance step 4; `calls.sales_disclaimer` CHECK |
| C-02 | Linter L-01–L-04; G1 `approve_needs_lint` CHECK |
| C-03 | Linter L-05–L-07; `creative_assets.carrier_gate` CHECK; G4 |
| C-04 | Linter L-08 + upload checklist |
| C-05 | `consent_records` append-only + `consent_hash_check` + `recipient` CHECK; K-08 drain paused; no lead purchase path exists |
| C-06 | `leads` has no free-text/health columns; `need_category` CHECK; zod rejects extra fields; linter L-12 |
| C-07 | `calls.sales_recorded`, `retention_until`; `on_enrollment` trigger; `app_config.retention_years`; sweeper |
| C-08 | `calls.sales_needs_soa` CHECK; `soa_records` |
| C-09 | `reviews_requests` CHECKs (incentive, sentiment_filtered); manual publish; REFUSED coded events |
| C-10 | `partners.fee_terms` CHECK; `reviews_requests.incentive` CHECK; nominal limits in the checklist |
| C-11 | `lp.can_contact()` (consent, suppression, quiet hours, max attempts); `suppression_list`; `contact_events.consent_check_result` |
| C-12 | RLS FORCE; `lp_ai_reader` masked views; hashed phone; audit_log chain; local-only call QA |
| C-13 | G1 `live_needs_approval`; G2 approved_at freeze; G3 `campaign_budget_changes` + evaluator never writes budgets; G4 carrier gate; G5 `can_contact` + router only auto-acks; G6 PR-only deploys |
| C-14 | REFUSED list below |

No missing trace.

**REFUSED + substitutes**
- REFUSED: coded custom event names to hide lead events from Meta (C-09 policy evasion) → upper-funnel optimization + Supabase-side judgment.
- REFUSED: publishing or ad-routing the Sunfire number (SALES_LINE, C-07) → public-line triage → SOA → Sunfire.
- REFUSED: syncing lead PII to Agent Factory CRM if it is a third party (C-05) → Supabase-native CRM + masked Sheet export.
- REFUSED: scraping Ad Library / competitor sites against ToS (C-09) → manual weekly capture, structure only.
- REFUSED: auto-dialing or bot calls to leads (TCPA/C-11, G5) → push to the agent + one-tap human call.
