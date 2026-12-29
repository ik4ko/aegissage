# Lead machine runbooks (PR-09, R-9 added in PR-10)

Plain steps for going live and for when something goes wrong. Spec §11 has
the original runbooks; this file is the version that matches what was built
in PR-01..PR-09. SQL here is for the Supabase **SQL editor** (it runs as the
owner); the website's service key cannot read `lp` tables directly.

Nothing in this file spends money, and nothing here touches ad accounts.

---

## A. Go-live order (G6)

Each step is one sitting. Do not skip ahead: the acceptance run (step 6)
only passes when everything before it is in place.

1. **Review and merge order.** PR-01 → PR-09 are stacked (each branches from
   the one before). Read each, merge in order.
2. **Apply the migrations** `supabase/migrations/20261221000000_*` through
   `20261228000000_*`, in file order, to the database the preview uses (see
   decision D-1 in the PR-09 description). They only add the `lp` schema and
   triggers; nothing in `public.*` changes except the STOP mirror trigger.
3. **Supabase setup** (README, PR-03 steps 1–5): expose `lp`, create your
   admin user + `lp.admins` row, redirect URLs (production and preview),
   Vault `phone_pepper` + `select lp.backfill_legacy();`, then approve the
   consent text at `/admin/consent`.
4. **Vercel env** (Production and Preview): `PHONE_HASH_PEPPER` (= Vault
   pepper), `LP_SPOOL_AGE_RECIPIENT` + Blob store (PR-04), `NTFY_TOPIC`,
   `ROUTER_TICK_SECRET` (PR-06), `GA4_API_SECRET`, `MEASURE_TICK_SECRET`
   (PR-08). Vault: `router_tick_url/secret`, `measure_tick_url/secret`.
5. **Optional:** approve the auto-reply at `/admin/auto-reply`.
6. **Acceptance run** (README "PR-09 → Running it"). All 12 green = the
   spend gate opens (`EXP-100-TEST` → `draft`). Keep the printed summary.
7. **Start the $100 test (G3, your decision).** Only then may a campaign be
   switched on; the database refuses an ENABLED campaign before step 6.

---

## B. When an acceptance step fails

The run is kept either way; fix the cause and run again (a new run uses a new
fictional number, so nothing collides).

| Step | Usual cause | Fix |
|---|---|---|
| start refused | pepper missing / consent text not approved / site shows other wording | README PR-03 step 4 or 5; redeploy if the wording changed |
| 1 | `spooled`: preview cannot reach Supabase or has no pepper; `409`: stale consent version | check the preview env; redeploy |
| 2 | consent row missing a value | should not happen with the real form; open an issue with the run id |
| 3 | a consent box was checked on load, or a page lost its form | a form change; revert it. Never ship a pre-checked box |
| 4 | page counts differ, or the database mirror is behind lib/site.ts | mirror: call `/api/internal/sync-leads` (daily cron) once, then rerun |
| 5 | lead not qualified (fraud score ≥ 50, e.g. run from outside the US) | run from the US; check `fraud_flags` on the lead |
| 6 | no push (NTFY_TOPIC differs between Vercel and the script) or email not sent (Resend env) | same topic in both; check `RESEND_API_KEY`, `NOTIFY_EMAIL_TO` |
| 7 | no tap in time, or tapped outside 08:00–21:00 ET | rerun in the day; tap the link the script prints |
| 8 / 9 / 12 | database rule changed | open an issue; do not start ads |
| 10 | `GA4_API_SECRET` missing on the preview, or GA4 answered a validation error | add the secret; the detail line names the GA4 field |
| 11 | report email not sent (`MEASURE_TICK_SECRET` / Resend), or counts included the test lead | env; a count mismatch is a bug: do not start ads |

---

## C. Incidents

**R-1 Ad disapproved / account restricted.** Pause the campaign. Compare the
cited policy with the ad and its landing page. Edit → new version → your
approval → appeal with the corrected ad. Never open a new account to get
around a restriction.

**R-2 More leads than you can call.** More than 4 A/B leads waiting in
staffed hours: pause paid campaigns (lowering spend needs no G3). Work
`/admin/queue` top down (A first). Resume when fewer than 2 are waiting.

**R-3 No push / router down.** The `[A] URGENT` email is sent for every lead
even when ntfy fails, so check your inbox first. Then:
```sql
select action, count(*), max(claimed_at) from lp.router_claims
 where claimed_at > now() - interval '1 day' group by 1;
select purpose, outcome, count(*) from lp.contact_events
 where occurred_at > now() - interval '1 day' group by 1, 2;
select * from net._http_response order by created desc limit 20;  -- the every-minute backstop
```
A missed public-line call: call back within 15 staffed minutes.

**R-4 Data loss suspicion (counts disagree).** Compare GA4 `generate_lead`
with `lp.events` `lead_submitted` by day. Spool: run
`node --experimental-strip-types --no-warnings scripts/lp-spool-replay.mjs --dry-run`
from your Mac, then without `--dry-run` (idempotent). Outbox:
```sql
select destination, status, count(*) from lp.event_outbox group by 1, 2;
```
Failed GA4 rows: "Send them again" at `/admin/conversions`.

**R-5 Consent dispute / STOP not honoured.** Within the hour, for the number
in question (`+1` and 10 digits):
```sql
select id, created_at, status, is_test from lp.leads where phone_hash = lp.hash_phone('+1XXXXXXXXXX');
select c.kind, c.channels, c.captured_at, c.source, c.page_url, v.id, v.sha256
  from lp.consent_records c left join lp.consent_text_versions v on v.id = c.consent_text_version_id
 where c.lead_id = '<lead id>' order by c.captured_at;
select occurred_at, channel, purpose, outcome, consent_check_result from lp.contact_events
 where lead_id = '<lead id>' order by occurred_at;
select channel, reason, created_at from lp.suppression_list where phone_hash = lp.hash_phone('+1XXXXXXXXXX');
select * from lp.audit_log where entity_id = '<lead id>' order by id;
```
If anything went out after a STOP: turn the auto-reply off at
`/admin/auto-reply` (the only automatic message to a person), press "They
asked to stop" on the lead, note the cause, and tell your FMO's compliance
contact.

**R-6 Carrier / FMO / CMS complaint.** R-5 queries plus
`lp.agent_lead_records` on the lead page (calls, SOA, applications), the
Sunfire recording, and the ad the person saw (`utm_content`). You write the
narrative; nothing is sent without your review.

**R-7 Deletion request.** Confirm identity by calling the number on file.
Then:
```sql
insert into lp.deletion_requests(lead_id, channel, verified_at)
values ('<lead id>', 'phone', now()) returning id;
select lp.redact_lead('<lead id>', '<request id>');
```
Removed: name, email and phone on never-enrolled leads. Kept, and say so in
the reply: consent records (proof of permission), the suppression hash (so
they are never contacted again), call / SOA / enrollment records (CMS and
carrier retention). Also say: encrypted nightly backups are kept 30 days,
so a copy made before the deletion is gone within 30 days (PR-10). If the
database is ever restored from a backup, run the `redact_lead` calls from
`lp.deletion_requests` again before anyone uses it.

**R-8 Bot traffic.** Signal: rule T-04p, or many leads from one network in
10 minutes (they get `fraud_score ≥ 50` and no auto-reply). Block the range
in the Vercel firewall, pause the campaign if it came from ads, report
invalid clicks to the ad platform.
```sql
select fraud_flags, count(*) from lp.leads where created_at > now() - interval '1 day' group by 1;
```

**R-9 Restore from backup (PR-10).** Signal: data lost or damaged in
Supabase. Stop: turn the router off (pause the cron jobs) so nothing is
sent from a half-restored database. Then:
1. GitHub → Actions → "Nightly encrypted backup" → the last green run from
   before the damage → download the artifact (zip).
2. On your Mac, check it first: `bash scripts/lp-backup/restore-drill.sh
   --file ~/Downloads/<artifact>.zip` (must say RESTORE DRILL PASSED).
3. Restore into a **new** Supabase project or branch (never over the damaged
   one until you have looked at both): add `--target "<its connection
   string>"`. The script refuses the production project id.
4. Re-enter the Vault secrets there (`phone_pepper` = Vercel
   `PHONE_HASH_PEPPER`, the tick URLs and secrets). Backups never hold them.
5. Re-run the R-7 redactions listed in `lp.deletion_requests`, then the
   acceptance run before pointing Vercel at it. Anything written after the
   backup (leads from the spool, calls you logged) is re-entered from the
   alert emails and the spool replay (R-4).

**Monthly restore drill (PR-10, spec §12).** First weekday of the month,
10 minutes: download last night's artifact, run `npm run backup:drill --
--file ~/Downloads/<artifact>.zip`. It must end with RESTORE DRILL PASSED.
If it fails, keep the output and fix it before relying on backups.
