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
