# Lead machine (Dec 2026)

- `systems-spec.md` — Prompt 2 build spec (architecture, data model, event contract, speed-to-lead, build order PR-01..PR-20, runbooks).
- Growth spec (Prompt 1) lives in the Claude doc "Aegis Sage Medicare lead machine spec".
- Migration: `supabase/migrations/20261221000000_lead_pipeline_v1.sql` creates the new `lp` schema. Additive only; does not touch `public.*`.

Decisions recorded Dec 20 2026:
- Geography: NJ, NY, PA only. NJ + NY ≥ 80% of effort. $100 test = NJ + NY, Meta only (Google Search waits on health-insurance certification).
- Retention: enrollment, SOA, sales/enrollment recordings 10 yrs; leads, consent (non-enrolled), contact logs, marketing assets 6 yrs.
- Agent Factory CRM sync = Erekle's own system; keep running (K-08 resolved).
- No OEP-switch targeting of MA members Jan 1–Mar 31 (42 CFR 422.2263). Test angles: plan ending (through Feb 28), turning 65, Medicare + Medicaid / Extra Help.

## PR-03: consent text v1, G2 approval, legacy backfill

- Migration `20261222000000_lp_consent_v1_backfill.sql` (not applied anywhere; G6).
  - Inserts consent text `lp-consent-en-2026-12-v1` as a **draft**. The wording lives in `lib/lp/consent-text.ts`; `npm run test:lp-consent` fails if the migration text drifts from it.
  - Approval only through `lp.approve_consent_text(id, sha256)`: admin listed in `lp.admins` **and** TOTP-verified session (aal2), hash must match what was shown, one hash-chained `audit_log` row. Direct UPDATE/INSERT of `approved_at` is refused even for the service role. Approved rows are frozen (edit/delete raise P0001).
  - `lp.is_admin()` now also requires aal2, so a magic link alone reads nothing.
  - `lp.backfill_legacy()` copies `public.contacts` into `lp.leads` + one `agent_entry` consent grant each (legacy grants never include text), and `public.sms_opt_outs` into `lp.suppression_list`. Contacts without a valid 5-digit ZIP are skipped and counted (no ZIP is invented). Idempotent. Runs automatically during the migration if the Vault secret `phone_pepper` already exists.
  - Trigger mirrors every new STOP from `public.sms_opt_outs` into `lp.suppression_list`; it only warns on failure, so the SMS webhook can never break.
- Agent pages: `/admin/login` (emailed one-time link) → `/admin/verify` (authenticator code) → `/admin/consent` (read + approve). Noindex, not in the sitemap, not linked from the public site. Runs on the anon key + session cookie, so RLS applies.
- Tests: `npm run test:lp-db` builds a throwaway local Postgres laid out like Supabase (pgcrypto in `extensions`, auth/vault stubs), applies every migration, and runs 45 checks. Needs local Postgres 16+; it never touches Supabase.

### One-time setup when PR-01..03 go to production (Erekle)
1. Supabase → Project Settings → Data API → Exposed schemas: add `lp`. (anon has no rights on `lp`; RLS is forced on every table.)
2. Supabase → Authentication → Users → Add user with your email. Then in the SQL editor: `insert into lp.admins(user_id) values ('<that user id>');`
3. Supabase → Authentication → URL Configuration → Redirect URLs: add `https://www.aegissage.com/admin/auth/callback` (and your Vercel preview domain's `/admin/auth/callback` if you want to try it on a preview).
4. Supabase → Vault: add secret `phone_pepper` (a long random value; the same value goes in Vercel as `PHONE_HASH_PEPPER` for PR-04). Then `select lp.backfill_legacy();` and keep the counts it returns.
5. Open `/admin/consent` on your phone, read the wording, tick the box, Approve. PR-04 (new intake) can only record permission after this.

## PR-04: `/api/intake`

- Migration `20261223000000_lp_intake.sql` (not applied anywhere; G6).
  - `lp.leads` gets `intake_key` (UNIQUE; the form's Idempotency-Key) and `intake_path` (`web` / `spool_replay` / `legacy_backfill`).
  - `lp.intake_lead(p jsonb)`: one transaction per submission. Same key again = same lead, nothing new written (double tap, retry, spool replay). Hashes the phone with the Vault pepper (refuses without it), ZIP → state, geo scope (paid traffic: NJ/NY; organic: NJ/NY/PA, from `app_config.geo_scope`), dedupe (same phone + ZIP within 30 days), fraud score (app flags + velocity: 4th real submission from one /24 or /48 in 10 min; points in `app_config.fraud_weights`), then the lead, the consent grant (refused unless the text is approved and the hash matches), the attribution touch, `lead_submitted`, and `lead_qualified` when Part A+B = yes, in scope, not a duplicate and fraud < 50 (rule `lq-v1`).
  - Test leads only on fictional `NXX-555-01xx` numbers, and every such number is a test.
  - `lp.log_agent_alert()`: records the interim agent alert email as an internal touch with its `can_contact()` result.
  - The service role reaches `lp` only through these functions (no table grants).
- Route `app/api/intake/route.ts`: honeypot → plain 200, nothing stored; strict zod (any extra field → 400, C-06); Idempotency-Key header must equal the body key; consent version + hash must be current (else 409 "please refresh"); then `lp.intake_lead`. The agent alert email (same format as `/api/contact`) goes out after the response until the PR-06 router replaces it.
- Fallback: database unreachable, pepper missing, or consent text not approved yet → the submission is encrypted to `LP_SPOOL_AGE_RECIPIENT` and written to private Vercel Blob `intake-spool/<date>/<key>.age`, and Erekle still gets the alert email. Replay from your Mac: `node --experimental-strip-types --no-warnings scripts/lp-spool-replay.mjs [--dry-run]` (idempotent; deletes a blob only after the database confirms the lead; prints counts only).
- Grade: the protected `scoreLead()` is unchanged; `gradeLead()` maps the new answers onto it (plan ending → A, turning 65 → B, review → B in AEP, costs/other → C).
- Not linked from any public form yet. The forms move to `/api/intake` in a later PR, after consent text v1 is approved.
- Tests: `npm run test:lp-intake` (17 checks, in `npm test`); `npm run test:lp-db` now also runs `test_intake.sql` (31 checks: synthetic steps 1, 2, 5, 12, idempotency, replay, dedupe, geo, fraud, refusals leave no rows).

### One-time setup for PR-04 (Erekle, when it goes to production)
1. On your Mac: `node scripts/lp-spool-keygen.mjs > ~/aegis-spool.key`. Keep that file (and a copy in your password manager). It prints `LP_SPOOL_AGE_RECIPIENT=age1...`.
2. Vercel → Project → Environment Variables: add `LP_SPOOL_AGE_RECIPIENT` (the age1... line).
3. Vercel → Storage → Blob: link a store to the project (free tier; this sets `BLOB_READ_WRITE_TOKEN`). Without it the spool is off and a database outage falls back to the alert email only.

## PR-05: TPMO disclaimer + counts as data

- Direction of truth: counts are still entered **only** in `tpmoCountsByArea` in `lib/site.ts` (CLAUDE.md). Pages render the disclaimer from it on the server, so a database outage can never blank or change a disclaimer. `lp.app_config.tpmo_counts` / `tpmo_disclaimer_text` is a **mirror** for database-side senders (auto-ack email in PR-06, daily report in PR-08, linter L-09 in PR-11). This is the reverse of the spec's wording ("read from app_config on all pages"); CLAUDE.md wins.
- `lib/lp/tpmo-config.ts` builds both config values from `lib/site.ts`, plus `renderTpmoDisclaimerText()`, the plain-text disclaimer exactly as `<TpmoDisclaimer />` renders it. The protected component is unchanged.
- Migration `20261224000000_lp_tpmo_config.sql` (not applied anywhere; G6):
  - `lp.sync_tpmo_config(counts, text, source)`: service role only. Refuses zero or text counts, missing or future dates, a wrong recheck date (must be the October 1 after the count), "estimate"/"placeholder" sources, areas outside NJ/NY/PA, SHIP wording, or text missing the CMS sentence. Writes only on change, with one hash-chained `audit_log` row (before/after counts, commit).
  - `lp.tpmo_disclaimer_en(area, name_scope)`: plain-text disclaimer for an area with the site's fallback rule (no recount → Bergen figures "in Bergen County, NJ"; no count at all → count-free wording).
  - Re-seeds both rows from `lib/site.ts`, which also fixes the PR-01 seed's Hudson date (2026-11-28 → 2026-11-17).
- Sync: the existing daily cron `/api/internal/sync-leads` calls `syncTpmoConfig()` after the drain. A recount merged into `lib/site.ts` reaches the database within a day; nothing to do by hand. Failure is logged and never breaks the lead drain.
- Tests:
  - `npm run test:lp-tpmo` (27 checks, in `npm test` and CI): the mirror equals `lib/site.ts`, the wording is the exact CY2027 sentence, the seed wording matches, and **no file outside `lib/site.ts` hard-codes a count** (acceptance grep).
  - `npm run test:tpmo-html` (after `npm run build`; in CI): acceptance step 4 on every prerendered page (115 today): the page text contains the disclaimer with the counts `tpmoAreasFor(route)` says it must state.
  - `npm run test:lp-db` now also runs `test_tpmo.sql` (30 checks).

## PR-06: router (speed-to-lead), Call button, auto-reply gate

- Migration `20261225000000_lp_router.sql` (not applied anywhere; G6).
  - **Privilege fix (important):** Postgres lets everyone execute a new function by default, and PR-03 gave signed-in users access to the `lp` schema. So any signed-up Supabase user (not only Erekle) could have called `lp.redact_lead()`, `lp.hash_phone()` or `lp.can_contact()`. Every `lp` function is now closed and only the API list is opened (agent: `is_admin`, `approve_consent_text`, `agent_*`, auto-reply approve/off; service role: intake, TPMO sync, router). `test_router.sql` fails if any other `lp` function is open. **Every later lp migration must end with the same revoke + grants.**
  - `lp.can_contact()`: a blocked touch no longer counts as one of the three call attempts.
  - Staffed hours from `app_config.staffed_hours`: `lp.in_staffed_hours()`, `lp.next_staffed_start()` (holidays list honored).
  - Router: `lp.router_due()` (what is due), `lp.router_claim()` (can_contact + exactly-once claim; a refusal is written at once as `blocked`), `lp.router_record()` (writes `contact_events` with the check made just before the send), `lp.router_expire_claims()`.
    - agent email `[A] URGENT` (existing format): at once, every lead.
    - push (ntfy): at once in staffed hours; after hours at 08:55 before the next opening; test leads at once. Masked: `A · 070xx · plan_ending · 0:42`. Tap opens `/admin/lead/<id>`.
    - repeat push: A leads with no call 3 minutes after the first push, staffed hours.
    - auto-reply: only if approved (below), the email box was ticked, not a duplicate, fraud score < 50; `can_contact('email','auto_ack')` at claim time. At most once: a send that never reports back is recorded `failed` after 10 minutes, never resent. Test leads get it only at an `@aegissage.com` address.
    - Legacy backfilled contacts never reach the router; nothing older than 24 hours is sent.
  - `app_config.auto_ack` starts **off**. `lp.approve_auto_ack(id, sha256)` (agent + TOTP, audited) turns it on for one exact template hash; the router passes the hash of the template in code, so any wording change stops it until re-approved. `lp.disable_auto_ack()` turns it off.
  - Agent functions (agent + TOTP only): `agent_lead`, `agent_call_attempt` (step 7: writes `contact_events` with the can_contact result **before** the dialer opens; returns the phone only when allowed; one row per tap key), `agent_queue`, `agent_suppress` (stop all / stop emails; hashes only; audited).
  - pg_cron job `lp-router-tick` every minute calls `lp.router_tick_http()`, which POSTs `/api/internal/router` only if Vault has `router_tick_url` and `router_tick_secret`.
- Code: `lib/lp/router.ts` (loop + ntfy, pure), `lib/lp/router-run.ts` (Supabase/Resend wiring), `lib/lp/auto-ack.ts` (template, hash, TPMO disclaimer with Bergen figures "in Bergen County, NJ"). `/api/intake` runs the router for the new lead right after responding (replaces the PR-04 interim alert); `/api/internal/router` is the sweep (`ROUTER_TICK_SECRET`).
- Agent pages: `/admin/queue` (A before B before C, then oldest), `/admin/lead/[id]` (big Call button, disabled with the reason when not allowed; contact history; "They asked to stop"), `/admin/auto-reply` (read the exact email, approve / turn off).
- Tests: `npm run test:lp-router` (14 checks: masked push, ntfy request, claim/record loop, auto-reply wording and hash); `npm run test:lp-db` now also runs `test_router.sql` (steps 6 DB half, 7, 8, 9; timing; claims; privileges). Both now run in CI.

### One-time setup for PR-06 (Erekle, when it goes to production)
1. Phone: install the free **ntfy** app, subscribe to a long random topic (make one with the command in `.env.example`). Vercel → Environment Variables: `NTFY_TOPIC` = that topic.
2. Vercel: `ROUTER_TICK_SECRET` = a random 40+ character value. Supabase → Vault: add `router_tick_secret` (same value) and `router_tick_url` = `https://www.aegissage.com/api/internal/router`.
3. Open `/admin/auto-reply`, read the email, approve it (or leave it off; everything else works without it).
4. Acceptance on the preview (PR-09's script automates it): a test lead on a fictional `201-555-01xx` number with an `@aegissage.com` email → push on the phone, `[A] URGENT` email, auto-reply (if approved), and the Call tap shows up under "Contact so far".

## PR-07: agent quick forms (calls, SOA, applications) + qualified_call

- Migration `20261226000000_lp_agent_forms.sql` (not applied anywhere; G6).
  - Agent functions (agent + TOTP only, append-only rows, one row per form key): `lp.agent_log_call`, `lp.agent_log_soa`, `lp.agent_log_enrollment`, `lp.agent_lead_records`. Ends with the PR-06 revoke + grants.
  - **Sales call without an SOA is rejected** twice over: the PR-01 CHECK `sales_needs_soa` (any writer) and the form function (plain reason). New trigger `calls_soa_check`: the SOA must be this person's and on file before plans were discussed. Same day is fine (no 48-hour wait, K-05).
  - Public line = triage only (new CHECK `public_is_triage`, C-07). Recorded line still needs the disclaimer at ≤ 60 s and before benefits (C-01) and a Sunfire recording (C-07).
  - An MA application needs an SOA whose scope covers MA; a Part D application needs one covering Part D. Medigap needs none.
  - Events by trigger, so every writer produces them exactly once (spec §4): `call_connected` (cc:), **`qualified_call`** (qc:, connected ≥ 60 s AND caller confirmed Parts A and B AND ZIP in scope), `soa_signed` (soa:), `application_submitted` (as:), `enrollment_effective` (ee:). Keys use the original row of a correction chain, so a correction never counts twice. Props are allow-listed: no PII, no carrier, no plan, no SOA scope.
  - Lead status only moves forward (contacted → qualified → soa → enrolled). `lp.on_enrollment()` now marks "enrolled" only for submitted, pending or effective applications; every application record still moves the lead to the 10-year class.
  - Retention: public-line calls 6 years, recorded-line calls, SOAs and applications 10 years (from `app_config.retention_years`).
- Agent page `/admin/lead/[id]` → "After the call": Log a call, Record the Scope of Appointment, Record an application, plus what is on record and what was counted. No notes box (C-06); the only typed fields are references (no spaces) and the insurance company name. "Parts A and B confirmed" starts at "Not asked" on purpose: the web answer does not count as confirmed.
- Tests: `npm run test:lp-agent-forms` (23 checks, in `npm test`); `npm run test:lp-db` now also runs `test_forms.sql` (59 checks: acceptance "sales call without SOA rejected" + "QC event fires", disclaimer timing, corrections, events, privileges, append-only).

### One-time setup for PR-07
Nothing new. It uses the PR-03 sign-in and the PR-06 privilege model.

## PR-08: measurement (outbox → GA4, Google Ads CSV, rules, daily report)

- Migration `20261227000000_lp_measurement.sql` (not applied anywhere; G6). Ends with the PR-06 revoke + grants.
  - **Outbox rows are written by a trigger on `lp.events`**, in the same transaction, with stripped payloads only (spec §4):
    - `ga4`: `lead_qualified` → `qualify_lead`, `qualified_call` → `qualified_call`. Params: `source_channel`, `campaign`, `line`. `non_personalized_ads: true`. Test events go to GA4's **validation** endpoint only, never collected (step 10).
    - `google_offline`: `lead_submitted`, `lead_qualified`, `qualified_call`, `application_submitted`, only for leads that arrived with a gclid. GCLID + conversion name + time + value 0. No hashed email/phone (no enhanced conversions, A-7). Test rows are built and marked `skipped_policy` ("never uploaded", step 10).
    - `meta_capi`: nothing until PR-13 (dataset category check, A-6). PR-13: `qualified_call` only, fbc only, and only after the agent records the check.
  - **K-11 (new conflict): `lead_submitted` is not sent to GA4 from the server.** The spec says "GA4 MP as `generate_lead`", but the browser already sends GA4 `generate_lead` after every stored form (`lib/analytics.ts`, PR #47). Sending a server copy too would count every lead twice. GA4 gets only what the browser cannot see (qualified lead, qualified call). To change this, edit `app_config.measurement.ga4.event_names`.
  - Drain (service role): `lp.outbox_claim('ga4')` / `lp.outbox_result()`. Backoff 1, 2, 4 … 128 min, 8 attempts, then `dead`; a 4xx or a validation error is `dead` at once; a send that never reports back within 10 min is `dead`, **not resent** (GA4 has no dedupe; an honest count beats a double one); rows older than 72 h are `dead` (GA4 refuses them). `lp.outbox_dead_alerts()` = one email per destination per day.
  - Rules: `EXP-100-TEST` (status `blocked_acceptance` until PR-09) and T-01p..T-08p, all `provisional` (K-01). `lp.evaluate_rules()` picks metrics from a fixed list (no SQL in config), honours `min_sample` (E-04), runs every 15 min, writes `rule_evaluations` only when a result changes plus one snapshot per rule per day, and never writes campaigns or budgets (G3). Spend and impressions are not recorded yet, so T-01p and T-08p say `no_data`; T-07p is inactive until the P1 max CPQC exists.
  - Speed and missed calls use the staffed-hours clock (`lp.staffed_minutes`). A lead not called yet counts with the time it has waited so far.
  - Daily report: `lp.funnel(from, to)` (aggregates, no tests, no legacy backfill), `lp.daily_report(day)`, `lp.report_claim()` = due at 07:30 ET for yesterday, exactly once (`lp.job_runs`). Retries a failed send up to 3 times.
  - Agent functions (agent + TOTP, audited): `agent_measurement`, `agent_offline_mark_uploaded`, `agent_outbox_replay('ga4')`.
  - pg_cron job `lp-measure-tick` every 5 minutes → `/api/internal/measure`, only once Vault has `measure_tick_url` + `measure_tick_secret`.
- Code: `lib/lp/ga4-mp.ts` (request + answer, refuses anything off the allow-list), `lib/lp/offline-csv.ts` (Google "conversions from clicks" CSV, New York time), `lib/lp/daily-report.ts` (report + alert wording), `lib/lp/measure.ts` (the tick, pure), `lib/lp/measure-run.ts` (Supabase/GA4/Resend wiring), `app/api/internal/measure` (`MEASURE_TICK_SECRET`; `?report=now` sends one report at once under its own key).
- Agent page `/admin/conversions`: where the copies went, the Google Ads upload rows (download the CSV → upload in Google Ads → tick "I uploaded this file" → those exact rows are marked sent), failed GA4 sends with "Send them again", last report.
- Report email goes to `advisor.email` (contact@aegissage.com): counts only. Spend, cost per QC and tap-to-call taps say "not recorded" / "in GA4" until a spend source exists (Demand-capture monitor, later).
- Tests: `npm run test:lp-measure` (18 checks: GA4 body and endpoints against a local fake GA4, refusals, CSV layout and injection, report wording, tick loop; in `npm test` and CI). `npm run test:lp-db` now also runs `test_measure.sql` (72 checks: outbox rows and PII-free payloads, step 10 DB half, backoff, dead letter, stale and too-old rows, staffed clock, rules and min sample, G3, step 11, report claim once, agent functions, privileges).

### One-time setup for PR-08 (Erekle, when it goes to production)
1. GA4 → Admin → Data streams → the aegissage.com web stream → Measurement Protocol API secrets → Create (any nickname). Vercel → Environment Variables: `GA4_API_SECRET` = that value. (Optional: in GA4 → Admin → Events, mark `qualify_lead` and `qualified_call` as key events.)
2. Vercel: `MEASURE_TICK_SECRET` = a random 40+ character value. Supabase → Vault: `measure_tick_secret` (same value) and `measure_tick_url` = `https://www.aegissage.com/api/internal/measure`.
3. Only when Google Search ads start (after the health-insurance certification): in Google Ads create four "Import → Conversions from clicks" actions named exactly `Lead`, `Qualified lead`, `Qualified call`, `Application submitted`. Until then the Google Ads list stays empty (no gclids).
4. Acceptance on the preview: `curl -H "Authorization: Bearer <MEASURE_TICK_SECRET>" "https://<preview>/api/internal/measure?report=now"` (PR-09's script automates it) → the report email arrives at contact@aegissage.com; a test lead leaves its counts unchanged.

## PR-09: acceptance run = the spend gate

- Migration `20261228000000_lp_acceptance.sql` (not applied anywhere; G6). Ends with the PR-06 revoke + grants.
  - `lp.acceptance_runs`: one row per run, opened by `acceptance_begin()`, closed once by `acceptance_finish()`, then frozen; never deleted.
  - Service-role functions, each limited to the run's own **test** lead (fictional `201/551/973/862-555-01xx`, never used before, so never a duplicate): `acceptance_begin` (refuses with a plain reason if the pepper is missing, the consent text is not approved, or the site shows other wording), `acceptance_check` (database half of steps 2, 4, 5, 6, 7, 9, 10, 11; read-only, no phone or email in the answer), `acceptance_quiet_hours` (step 8, written to `audit_log`), `acceptance_suppress` (step 9: one suppression row on the fictional number only, never the email), `acceptance_append_only_probe` (step 12, rolled back), `acceptance_finish`.
  - `acceptance_finish` re-checks every step the database can see **itself**; the script only supplies what the database cannot see: 1 (HTTP 200, not spooled), 3 (browser), 4 (page HTML), 6 (ntfy received). All 12 green → `experiments.acceptance_test_passed_at = now()` and `EXP-100-TEST` moves `blocked_acceptance → draft`. A failed run is kept and changes nothing. One audit row either way.
  - **The gate:** `acceptance_test_passed_at` can be set only by `acceptance_finish` (direct UPDATE refused, even as owner); an experiment cannot be `running` without it; a campaign cannot be `ENABLED` / active / running / live while `EXP-100-TEST` has no pass. Starting the test (status `running`, start date) stays your G3 decision.
- Script `scripts/e2e-synthetic.ts` (`npm run acceptance -- --base https://<preview>`): steps 3 + 4 first (read-only), then the test form, router, ntfy topic poll, **one Call tap from you** (step 7), quiet hours, suppression, `/api/internal/measure?report=now` (GA4 drain + report email), then `acceptance_finish`. Prints the 12 lines and exits 0 only on a pass. Refuses to start outside 08:00–20:30 New York time (the Call tap would be refused in quiet hours). Logic in `lib/lp/acceptance.ts`.
- `--pages-only`: steps 3 + 4 (page half) with no database and no lead; CI now runs it against the built site (Playwright, real browser after hydration). The lead-form pages checked are `/`, `/contact`, `/about`, `/book` (8 consent boxes today).
- Workflow `.github/workflows/acceptance.yml` (Actions → "Acceptance run (spend gate)" → Run workflow): same script from GitHub. It appears in the Actions list only once this file is on `main`; before that, run it from your Mac.
- Tests: `npm run test:lp-acceptance` (21 checks, in `npm test` and CI); `npm run test:lp-db` now also runs `test_acceptance.sql` (36 checks: preconditions, a full green run, the gate before and after, a failed run changes nothing, a real lead is refused, privileges).
- Runbook for go-live and incidents: `runbooks.md`.

### Running it (Erekle, once PR-01..09 are applied and the preview has its env)
Pick a weekday 09:00–20:00 ET, phone in hand, signed in at `<preview>/admin`.
- From your Mac: put the five values below in your shell (or `.env.local`, never committed) and run `npm run acceptance -- --base https://<preview>`.
- Or from GitHub (after PR-09 is on `main`): add the secrets once, then Actions → Run workflow → paste the preview URL.

| Value | Where it comes from |
|---|---|
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | the Supabase project the preview writes to (Project Settings → API) |
| `NTFY_TOPIC` (`NTFY_TOKEN` if set) | the same values as in Vercel |
| `MEASURE_TICK_SECRET` | the same value as in Vercel |
| `VERCEL_AUTOMATION_BYPASS_SECRET` | only if previews are protected (Vercel → Settings → Deployment Protection → Protection Bypass for Automation) |

When the log prints `STEP 7`, open the printed lead link on your phone, tap Call, hang up. About 3–5 minutes in total. You also receive: the TEST push, the `[A] URGENT` email, the auto-reply at contact@aegissage.com (if approved) and a "report now" email.

## PR-10: nightly encrypted backup + restore drill

- No migration. Nothing in the site or the database changes.
- Workflow `.github/workflows/lp-backup.yml`, every night at 08:23 UTC (03:23 New York in winter), and by hand (Actions → "Nightly encrypted backup" → Run workflow). **Off until `LP_BACKUP_ENABLED` = `true`** (setup below), so it never fails before it is set up.
  1. `pg_dump` (Postgres 17, custom format) of the `lp` and `public` schemas. Not backed up: `auth`, `vault` (phone pepper, tick secrets), `storage`, `cron`. Row counts are taken just before and just after the dump.
  2. **Restore check on every run:** the dump is restored into a throwaway Postgres on the runner (Supabase stand-ins from `scripts/lp-db-test/stubs.sql`, the source's role names) and every table's row count must lie between the two source counts. A dump that does not restore fails the run.
  3. `tar(db.dump + manifest.json + roles.txt)` is encrypted with **age** to `LP_BACKUP_AGE_RECIPIENT` and uploaded as an Actions artifact, **kept 30 days** (`retention-days: 30`), with a `.sha256`. The plaintext is deleted; the private key is never on GitHub.
  - **The repository is public.** Anyone signed in to GitHub may be able to download the artifact. It holds ciphertext only: the table list and row counts are inside the encrypted file, and the log prints only file size, table count and "restore check passed" (tested). Use a post-quantum key (below) because these copies hold leads for up to 30 days.
  - A failed run sends GitHub's own failure email to the repository owner. GitHub turns off scheduled workflows in a public repository after 60 days with no repository activity and warns by email first; re-enable it on the Actions page if that happens.
  - Reads production through the connection string; never writes to it.
- Restore drill `scripts/lp-backup/restore-drill.sh` (`npm run backup:drill -- --file <artifact.zip>`), monthly on your Mac (spec §12): ciphertext sha256 → decrypt with your key → dump sha256 = manifest → restore into a throwaway local Postgres (or `--target` a new Supabase project/branch; the production project id is refused) → **every table has exactly the row count of that night** → consent text hashes and `app_config` present → plaintext deleted. Exit 0 and `RESTORE DRILL PASSED` = pass.
- Recovery steps: `runbooks.md` R-9. Deletion requests (R-7): the reply now also says backups age out within 30 days, and a restore re-runs the `lp.deletion_requests` redactions.
- Tests: `npm run test:lp-backup` (31 checks, in CI; needs Postgres + age). Builds a database from every migration, fills it with the database tests' leads, consent, events and audit chain, backs it up with a throwaway key, and checks: restore check, ciphertext only, no table or URL in the log, drill passes (also from the artifact zip), restored audit hash chain identical, append-only triggers still refuse UPDATE, sequences continue, wrong key / damaged file / production target refused, workflow is nightly, 30 days, off until enabled, never on pull requests.
- Cost: $0 (public repository: Actions minutes and artifact storage are free).

### One-time setup for PR-10 (Erekle, after merge; about 10 minutes)
1. Mac: `brew install age postgresql@17`, then make the backup key: `age-keygen -pq -o ~/aegis-backup.key` (prints `Public key: age1pq1...`). Put a copy of the file in your password manager. Never in Git, Vercel or GitHub.
   (If you prefer one key for everything, the spool key `~/aegis-spool.key` also works; its public key is `LP_SPOOL_AGE_RECIPIENT`. It is not post-quantum.)
2. Supabase → Project Settings → Database → Connection string → **Session pooler** (GitHub's runners have no IPv6, so not "Direct"), with the database password filled in.
3. GitHub → this repository → Settings → Secrets and variables → Actions:
   - Secrets → New: `LP_BACKUP_DB_URL` = the string from step 2.
   - Variables → New: `LP_BACKUP_AGE_RECIPIENT` = the `age1pq1...` public key; `LP_BACKUP_ENABLED` = `true`.
4. Actions → "Nightly encrypted backup" → Run workflow. When it is green, download the artifact and run the drill once: `npm run backup:drill -- --file ~/Downloads/<artifact>.zip`.

## PR-11: creative registry + linter

- Linter `lib/lint.ts` (version `creative-lint-2026-12-29.1`, bump on any rule change). Rules L-01 to L-13 from spec §7, plus **L-14** (copy that asks people to switch plans cannot pass or go live from January 1 to March 31, the Dec 20 2026 decision) and **CHECKLIST** (the recording checklist, and captions of 7 words or fewer). A FAIL blocks approval. Notes (warnings) do not.
  - L-09 accepts the disclaimer only word for word, with today's counts from `tpmoCountsByArea` in `lib/site.ts` (the same place pages read; no counts in the linter). Accepted: each counted area, the same counts "in Bergen County, NJ" for a place with no count of its own, and the version without counts (with a note that the counted one is the default). Text messages without it get a note only.
  - Georgian and Russian assets cannot pass until the KA/RU disclaimer wording is approved (PR-19).
  - Carrier names that are also ordinary words (Clover, Devoted, Horizon, Jefferson) count only when capitalised.
- `/admin/assets` (agent with TOTP only): the list of creatives; **New creative**; one page per creative with every version, the check results in plain words, **Approve** (G1, plus G4 when an insurance company is named), **Mark live** (after you publish by hand, with where it runs), **Mark paused**, **Stopped for good / Retired**. "Check (saves nothing)" runs the linter without saving. Every save is a new version (`asset_id` = `{angle}-{hook}-{format}-{length}`, e.g. `A-LOCAL-H1-vid-45`); use `{asset_id}-v{n}` as the ad's `utm_content`.
- CLI for script drafts before recording: `npm run lint:creative -- script.txt --draft` (lines starting `CAPTION:` are captions; text after `---END CARD---` is the end card). Exit 1 on any FAIL.
- Migration `20261229000000_lp_creative_registry.sql` (**not applied anywhere**):
  - `creative_assets` gets `content` (the checked text), `hook_id`, `format`, `length_code`, `created_at`, `created_by`, a form key. A version's text, lint result, language, type and carrier approval never change after insert; approval is set once; status moves only draft → retired, linted → approved → live ⇄ paused → killed → retired.
  - Insert check for every writer: a new row starts as `draft` or `linted`, never approved. A "pass" must have no FAIL finding, and the database re-checks the CMS disclaimer sentences, SHIP, a free-text box, carrier names without approval and KA/RU itself (a forged pass is refused as `lint_mismatch`).
  - `agent_save_asset`, `agent_approve_asset` (needs the sha256 of the text you were shown, the newest version, and carrier approval when named), `agent_set_asset_status` (refuses switch-plans copy going live Jan 1–Mar 31), `agent_assets`. Each writes `audit_log`. The old direct-update policy on `creative_assets` is dropped.
  - Retention 6 years (marketing assets), never deleted.
- Not in this PR: uploading the video or image file to storage (`assets/{asset_id}/v{n}/…` in spec §7) and the 24h/72h/7d metric pullback. The registry stores and checks the words; `storage_uri` points at the stored text.
- Tests: `npm run test:lp-creative` (53 checks: every rule fails on its pattern, allowed wordings pass, form parser), `npm run test:lp-db` (new `test_creative.sql`: privileges, refusals, forged passes, immutability, status machine, G1/G4, MA window, audit; all earlier checks still pass).

### One-time setup for PR-11
Nothing beyond PR-03 (agent sign-in with TOTP).

## PR-12: Google Ads offline conversions, sent by the website

### Policy check (A-7), done Dec 30 2026
- Google Ads **customer data policies** list "health or medical information" as a sensitive category; conversions in it cannot be used for **enhanced conversions** (hashed email/phone).
- Google Ads **health in personalized advertising**: health is a sensitive interest category; **Customer Match** is not supported there.
- Neither page names insurance or Medicare, so the safe reading is "treat it as health".
- Decision: the upload stays **GCLID only** (click id, step, time, $0, our row id as the transaction id). No email, phone, ZIP or hashed identifier; no Customer Match; no consent flag is sent (we would be claiming something we do not record).
- Google now requires **new** offline conversion integrations to use the **Data Manager API** (since June 15 2026); the old Google Ads API upload is only for existing allow-listed integrations. So this PR uses the Data Manager API (`POST https://datamanager.googleapis.com/v1/events:ingest`, scope `datamanager`).
- Policy version string: `google-ads-gclid-only-2026-12-30`. Turning the upload on requires you to confirm it; if Google's rules change, the next policy check bumps the version and the switch must be confirmed again.

### What it does
- Migration `20261230000000_lp_google_ads_upload.sql` (**not applied anywhere**; G6). Ends with the PR-06 revoke + grants.
  - `app_config.measurement.google_offline` gains `mode` (`csv` = the PR-08 hand upload, the default; `api` = the website sends), `max_age_days` 90, `policy_version`.
  - `lp.agent_set_offline_mode(mode, policy_version)` (agent + TOTP, audited): `api` only with the exact current policy version and Google conversions enabled; `csv` any time.
  - `outbox_claim('google_offline')` works only in `api` mode. Unlike GA4, a send that never reports back is **tried again**: the transaction id is the outbox row id, and Google keeps one conversion per id. Rows older than 90 days die with a plain reason (Google refuses them).
  - `outbox_result` stores Google's `requestId` on the row (`provider_ref`), so any send can be traced in Google's request status.
  - In `api` mode the CSV "I uploaded this file" confirm is refused (no double upload), and failed Google rows can be sent again (`agent_outbox_replay('google_offline')`).
  - `lp.agent_offline_status()`: mode, counts, last send, last problem, last switch. No click ids.
- Code: `lib/lp/google-ads-dm.ts` (pure: request per conversion action, allow-listed payload, answers, service-account JWT / OAuth refresh sign-in), `lib/lp/google-ads-run.ts` (env, sign-in, HTTP, connection check), the 5-minute tick (`lib/lp/measure.ts`) gains a Google step: only in `api` mode and only after sign-in works (a setup problem leaves rows waiting, never dying); one request per conversion action; if Google refuses a batch, rows are re-sent one by one so only the bad row dies. Test leads are never sent (they stay `skipped_policy`, acceptance step 10).
- `/admin/conversions`: "Google Ads: automatic upload" (what is sent and why, **Check the connection** = a `validateOnly` request with a fictional click id that stores nothing, **Turn on automatic upload** with the policy tick box, **Turn it off**, **Send failed rows again**). The file section shows only while the upload is off.
- Tests: `npm run test:lp-google-ads` (16 checks, in `npm test` and CI: GCLID-only body, refusals, answers, signed JWT, tick: csv mode / failed sign-in claim nothing, per-action batches, one-by-one on a 400, network retry). `npm run test:lp-db` now also runs `test_google_ads.sql` (privileges, policy gate, audit, claim/result, silent-send retry with the same id, backoff, dead on 400, 90 days, replay, back to csv, GA4 unchanged).
- Cost: $0 expected. Google's setup guide asks for no billing account and no developer token. If Google Cloud asks for billing in setup step 2, stop there (the $0 software default) and tell Claude.

### One-time setup for PR-12 (Erekle; only when Google Search ads start)
Nothing to do now: Google Search ads wait for the health-insurance certification, so there are no gclids yet. When they start:
1. Google Ads → Goals → Conversions → New → Import → "Conversions from clicks": the four actions named exactly `Lead`, `Qualified lead`, `Qualified call`, `Application submitted` (PR-08 step 3). Note each one's numeric id (open the action; it is in the page address, usually after `ctId=`).
2. Google Cloud console (your own Google account; free): create a project → enable the **Data Manager API** → IAM → Service accounts → create one (e.g. `aegis-conversions`) → Keys → Add key → JSON. Keep the file in your password manager.
   (If key creation is blocked by an organization policy, use the OAuth route instead: OAuth client "Desktop" + a refresh token with the `https://www.googleapis.com/auth/datamanager` scope; set the app to "In production", because refresh tokens of apps in "Testing" stop working after 7 days.)
3. Google Ads → Admin → Access and security → add the service account's email (…@….iam.gserviceaccount.com) as a user with **Standard** access.
4. Vercel → Environment Variables (Production and Preview): `GOOGLE_ADS_CUSTOMER_ID` (your 10-digit Google Ads id), `GOOGLE_ADS_CONVERSION_ACTIONS` = `{"lead_submitted":"<id>","lead_qualified":"<id>","qualified_call":"<id>","application_submitted":"<id>"}`, `GOOGLE_DM_SERVICE_ACCOUNT_JSON` = the key file's contents. (`GOOGLE_ADS_LOGIN_CUSTOMER_ID` only if you use a manager account.)
5. `/admin/conversions` → **Check the connection**. When it passes, mark any downloaded file as uploaded, tick the box, **Turn on automatic upload**. From then on there is nothing to do by hand; failures show on the page and in the once-a-day "failed sends" email.

## PR-13: Meta Conversions API (after the dataset category check)

### Policy (spec §4 "Platform rules", A-6)
- Meta reportedly puts health insurance in the **Financial products and services** special ad category, and its health and wellness data rules can limit which events a dataset accepts (A-6 is still **U**: a secondary source). So nothing is sent until you look at the aegissage.com dataset in Events Manager and **record what it shows** on `/admin/conversions`.
- **One event only**: the custom event `qualified_call` (spec §4 event table). Leads, SOAs and applications are never sent. Renaming events so Meta cannot tell what they are is **refused** (C-09). Meta campaigns are judged on Supabase `qualified_call` by UTM campaign, not in Meta.
- **What leaves, per event**: `event_name` `qualified_call`, `event_time`, `event_id` (our outbox row id: Meta de-duplicates on event id + name, so a retry never counts twice), `action_source` `phone_call`, and `user_data.fbc` built from the Meta click id (`fb.1.<when the click was seen>.<fbclid>`). No email, phone, name, ZIP, IP, user agent, nothing hashed, no `custom_data`, no page URL. Only leads that arrived from a Meta ad click (fbclid) get a row.
- Meta accepts events up to 7 days old and fails the whole batch for an older one, so rows older than 167 hours die with a plain reason.
- Note version: `meta-capi-fbc-only-2026-12-31`. Turning sending on needs you to confirm it.

### What it does
- Migration `20261231000000_lp_meta_capi.sql` (**not applied anywhere**; G6). Ends with the PR-06 revoke + grants.
  - `app_config.measurement.meta_capi`: `enabled` false, `events` `{qualified_call: qualified_call}`, `max_age_hours` 167, `check_version`, `check_max_age_days` 90, `dataset_check` (null until recorded).
  - `lp.agent_meta_record_check(category, restriction, accepted)` (agent + TOTP, audited): fixed choices only (category: none shown / Financial products and services / Health and wellness / other; restriction: none / limited / blocked; `qualified_call` accepted yes/no). A check that says **blocked** or **not accepted** turns sending off at once.
  - `lp.agent_set_meta_capi(on, check_version)` (agent + TOTP, audited): on only with a check that is on file, under 90 days old, not blocked, accepts the event, and the current note version. Off any time.
  - `lp.meta_capi_on()` (service role) is the single gate. The outbox trigger writes **no Meta row at all** while it is off (no back-fill when it is turned on). GA4 and Google rows are unchanged.
  - `outbox_claim('meta_capi')` only while on; a silent send is tried again with the same event id; `agent_outbox_replay('meta_capi')` only while on. `lp.agent_meta_status()`: on/off, the check, counts, last send, last problem. No click ids.
- Code: `lib/lp/meta-capi.ts` (pure: config, allow-listed rows, request, answers), `lib/lp/meta-capi-run.ts` (env, HTTP, read-only connection check), the 5-minute tick gains a Meta step (claims only while the database says on; one request per batch; a refused batch is re-sent one by one so only the bad row dies). The token is sent in the request body, never the URL.
- `/admin/conversions` → "Meta: qualified calls from Meta ads": what is sent, **1. The dataset check** (three questions), **2. Sending** (Check the connection = reads the dataset id, sends no event; Turn on with the tick box; Turn off; Send failed rows again).
- Tests: `npm run test:lp-meta-capi` (12 checks, in `npm test` and CI). `npm run test:lp-db` now also runs `test_meta_capi.sql` (56 checks: privileges, no rows before the check, check choices, blocked/stale/old-version refusals, audit, fbclid-only payload, only `qualified_call`, no row without a Meta click, test leads skipped, claim/result with fbtrace id, silent-send retry with the same id, 167 h, replay, a blocked check turns sending off, GA4 unchanged).
- Cost: $0 (the Conversions API has no fee).

### One-time setup for PR-13 (Erekle; only when Meta ads start)
1. Events Manager → the aegissage.com dataset (or create one: Connect data sources → Web) → **Settings**. Read any notice about a category or limited data, and whether custom events such as `qualified_call` are allowed. Take a screenshot for A-6.
2. `/admin/conversions` → **1. The dataset check** → answer the three questions → Save.
3. Business Settings → Users → **System users** → add one (Admin or Employee) → Assign assets: the dataset → **Generate token** (permission `ads_management` is not needed; the dataset access is). Keep the token in your password manager.
4. Vercel → Environment Variables (Production and Preview): `META_DATASET_ID` (the dataset's number) and `META_CAPI_TOKEN`. Optional: `META_TEST_EVENT_CODE` from Events Manager → Test events, to try it first (events then show only under Test events).
5. `/admin/conversions` → **Check the connection** → tick the box → **Turn sending to Meta on**. Re-record the check every 90 days or whenever Meta shows a new notice; the page says when it is out of date.

## PR-14: SEO page generator + gate + automatic noindex

- No migration. Nothing in the database changes.
- **Gate** `lib/seo-gate.ts` (version `seo-gate-2027-01-01.1`, pure) runs on every build over every `/medicare-*` local page. Rules from spec §8:
  - S-01 reviewed by Erekle (`reviewed` date, under 12 months; the page then shows "Written and reviewed by Erekle Niniashvili, licensed insurance broker, NPN …, reviewed <date>"). · S-02 two or more local-help sources on a state, county or city government site (medicare.gov, ssa.gov, va.gov do not count as local), read within 12 months. · S-03 the TPMO disclaimer resolves: in ZIP_ROUTES; outside Bergen County in ROUTE_TPMO_AREAS with Bergen figures scoped "in Bergen County, NJ". · S-04 three or more visible questions with answers (the FAQPage schema), and for generated pages `faqProvenance` = from real triage calls, written by Erekle. · S-05 at least 40% unique (1 − highest 5-word-shingle Jaccard with any other local page). · S-06 a live parent (no orphans); a town links to 2+ towns in its county and to an intent page. · S-07 creative-linter page rules (L-01 free, L-02 superlatives, L-05 carriers, L-08 government, L-10 phone, L-11 review incentive, L-12 health fields, L-13 SHIP). County-office, library, NJSave and 1-800-MEDICARE lines and the Medigap term "guaranteed issue" are allowed on pages. · S-08 no TODO/TBD/placeholder and no empty field. · S-09 at most 5 new pages in any 7 days, none dated in the future. · S-10 NJ + NY at least 80% of indexed local pages (a PA page that would break it is held).
  - **Generated pages are enforced**: a failure makes the page `noindex, follow` and drops it from the sitemap automatically (`gatedLocationMetadata`, `isIndexableLocation`). Compliance wording (S-07) or unfinished text (S-08) on a published generated page **fails the build**, because a noindex page is still public.
  - **The 21 pages live before PR-14 are report-only**: checked and listed (`npm run seo:gate`, build warning), never de-indexed by the gate. Today every one of them misses at least S-01 (no review date on file). Test `test:seo-gate` fails if any of them would be held.
  - Spec wording "no recount → the count-free disclaimer" is replaced by the CLAUDE.md rule (Bergen figures, "in Bergen County, NJ"), as in PR-05.
- **Generator** `scripts/gen-page.ts` (`npm run gen:page`): writes structure only, never copy. `--type town` (parent = county page, or the state/city hub with `--county`) or `--type town-intent --intent turning-65|plan-ending|coverage-review --parent <town>` (URL `/medicare-<slug>`, linked from its town under "Going more local"). Adds a **draft** entry to `lib/generated-locations.ts` and its route file; a draft is a 404, not linked, not counted, not in the sitemap. Refuses states outside NJ/NY/PA, existing slugs, missing parents. `--publish <slug>` checks the gate first, then sets the published date and adds the ZIP_ROUTES / ROUTE_TPMO_AREAS lines.
- `npm run seo:gate` prints the report (also in CI); exit 1 only when a published generated page is held.
- Tests: `npm run test:seo-gate` (26 checks, in `npm test` and CI).

### How a new page gets made (Claude Code on a branch; Erekle's part marked)
1. `npm run gen:page -- --type town --slug ridgefield --name Ridgefield --state NJ --county "Bergen County" --parent bergen-county`
2. Write the page's own headline, intro, description and sections; add local help read on its official page.
3. **Erekle**: three or more questions people really asked on calls (no names, no health details) with his answers, then `faqProvenance` and `reviewed`.
4. `npm run gen:page -- --publish ridgefield`, build, open the PR (G1 content + G6 merge). At most 5 a week.
