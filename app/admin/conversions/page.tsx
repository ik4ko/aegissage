import Link from 'next/link';
import { requireAdmin } from '@/lib/lp/admin-auth';
import { fmtEt } from '@/lib/lp/admin-labels';
import { DESTINATION_LABEL, STATUS_LABEL, type AgentMeasurement } from '@/lib/lp/measure-admin';
import { ga4Config } from '@/lib/lp/measure-run';
import { OFFLINE_CONVERSION_NAMES, buildOfflineCsv, nyTime } from '@/lib/lp/offline-csv';
import { googleAdsReadiness } from '@/lib/lp/google-ads-run';
import { metaReadiness, metaTestEventCode } from '@/lib/lp/meta-capi-run';
import {
  checkGoogleAds,
  checkMeta,
  markOfflineUploaded,
  recordMetaCheck,
  replayGa4,
  replayGoogle,
  replayMeta,
  setMetaCapi,
  setOfflineMode,
} from './actions';

export const dynamic = 'force-dynamic';

const ERRORS: Record<string, string> = {
  unticked: 'Tick the box to confirm you uploaded the file in Google Ads.',
  failed: 'That did not go through. Nothing was changed.',
  policy: 'Tick the box to confirm you read the note about what is sent to Google.',
  notready: 'The Google Ads account is not set up on the website yet (see the list below). Nothing was changed.',
  metacheck: 'Pick one answer for each of the three questions about the Meta dataset. Nothing was changed.',
  metanotready: 'The Meta dataset is not set up on the website yet (see the list below). Nothing was changed.',
  metaon: 'Meta sending was not turned on: record a current dataset check that accepts the event first. Nothing was changed.',
};

const META_CATEGORY_LABEL: Record<string, string> = {
  none_shown: 'no category shown',
  financial_products_services: 'Financial products and services',
  health_wellness: 'Health and wellness',
  other: 'another category',
};
const META_RESTRICTION_LABEL: Record<string, string> = {
  none: 'no restriction',
  limited: 'some data or events limited',
  blocked: 'events blocked',
};

type MetaStatus = {
  on: boolean;
  enabled: boolean;
  check_version: string;
  check_max_age_days: number;
  max_age_hours: number;
  check_usable: boolean;
  dataset_check: {
    category: string;
    restriction: string;
    qualified_call_accepted: boolean;
    check_version: string;
    recorded_at: string;
    by: string | null;
  } | null;
  counts: Record<string, number>;
  last_sent: { at: string; ref: string | null } | null;
  last_error: string | null;
};

type OfflineStatus = {
  mode: 'csv' | 'api';
  enabled: boolean;
  policy_version: string | null;
  max_age_days: number;
  counts: Record<string, number>;
  last_sent: { at: string; ref: string } | null;
  last_error: string | null;
  last_change: { at: string; detail: { from: string; to: string; by?: string } } | null;
};

/**
 * Where measurement copies go (spec §4): Google Analytics (sent by the
 * server), Google Ads (a CSV you upload by hand, or the PR-12 automatic
 * upload once you turn it on), and the daily
 * report. Counts and click ids only; no names, phones or emails here.
 */
export default async function Conversions({
  searchParams,
}: {
  searchParams: Promise<{ ok?: string; e?: string; n?: string; check?: string; mcheck?: string; why?: string }>;
}) {
  const { supabase } = await requireAdmin();
  const sp = await searchParams;
  const { data, error } = await supabase.schema('lp').rpc('agent_measurement');
  const m = (data ?? null) as AgentMeasurement | null;
  const { included, skipped } = buildOfflineCsv(m?.offline_pending ?? []);
  const deadGa4 = m?.dead.find((d) => d.destination === 'ga4');
  const ga4Ready = Boolean(ga4Config());
  const st = ((await supabase.schema('lp').rpc('agent_offline_status')).data ?? null) as OfflineStatus | null;
  const gads = googleAdsReadiness();
  const apiMode = st?.mode === 'api';
  const mst = ((await supabase.schema('lp').rpc('agent_meta_status')).data ?? null) as MetaStatus | null;
  const meta = metaReadiness();
  const metaTest = metaTestEventCode();
  const chk = mst?.dataset_check ?? null;
  const chkUsable = Boolean(mst?.check_usable);

  return (
    <div className="space-y-8">
      <p>
        <Link href="/admin" className="text-ember-deep underline underline-offset-4">← Agent tools</Link>
      </p>
      <h1 className="font-display text-3xl">Conversions and daily report</h1>

      {sp.ok === 'marked' ? <p role="status" className="rounded-lg bg-white p-4 font-semibold">Marked {sp.n} rows as uploaded.</p> : null}
      {sp.ok === 'replayed' ? <p role="status" className="rounded-lg bg-white p-4 font-semibold">{sp.n} Google Analytics sends will be tried again within 5 minutes.</p> : null}
      {sp.ok === 'replayed-google' ? <p role="status" className="rounded-lg bg-white p-4 font-semibold">{sp.n} Google Ads rows will be tried again within 5 minutes.</p> : null}
      {sp.ok === 'mode-api' ? <p role="status" className="rounded-lg bg-white p-4 font-semibold">Automatic Google Ads upload is on. Rows go out within 5 minutes.</p> : null}
      {sp.ok === 'mode-csv' ? <p role="status" className="rounded-lg bg-white p-4 font-semibold">Back to the file upload. The website sends nothing to Google Ads.</p> : null}
      {sp.check === 'ok' ? <p role="status" className="rounded-lg bg-white p-4 font-semibold">Connection check passed for all four conversions. Nothing was stored in Google Ads.</p> : null}
      {sp.check === 'fail' ? <p role="alert" className="rounded-lg bg-white p-4 font-semibold text-ember-deep">Connection check did not pass: {sp.why ?? 'unknown'}. Nothing was stored.</p> : null}
      {sp.ok === 'meta-check' ? <p role="status" className="rounded-lg bg-white p-4 font-semibold">Meta dataset check saved.</p> : null}
      {sp.ok === 'meta-check-off' ? <p role="status" className="rounded-lg bg-white p-4 font-semibold">Meta dataset check saved. It does not accept the event, so sending to Meta is now off.</p> : null}
      {sp.ok === 'meta-on' ? <p role="status" className="rounded-lg bg-white p-4 font-semibold">Sending to Meta is on. New qualified calls from Meta ad clicks go out within 5 minutes.</p> : null}
      {sp.ok === 'meta-off' ? <p role="status" className="rounded-lg bg-white p-4 font-semibold">Sending to Meta is off. The website sends nothing to Meta.</p> : null}
      {sp.ok === 'replayed-meta' ? <p role="status" className="rounded-lg bg-white p-4 font-semibold">{sp.n} Meta rows will be tried again within 5 minutes.</p> : null}
      {sp.mcheck === 'ok' ? <p role="status" className="rounded-lg bg-white p-4 font-semibold">Meta connection check passed. No event was sent.</p> : null}
      {sp.mcheck === 'fail' ? <p role="alert" className="rounded-lg bg-white p-4 font-semibold text-ember-deep">Meta connection check did not pass: {sp.why ?? 'unknown'}. No event was sent.</p> : null}
      {sp.e ? <p role="alert" className="rounded-lg bg-white p-4 font-semibold text-ember-deep">{ERRORS[sp.e] ?? ERRORS.failed}</p> : null}
      {error || !m ? <p role="alert">Could not load: {error?.message ?? 'no data'}</p> : null}

      {m ? (
        <>
          <section className="space-y-3">
            <h2 className="text-2xl font-semibold">Daily report</h2>
            <p>
              Goes to your inbox at 7:30 in the morning (New York time) with yesterday&apos;s counts. Test leads are left out.
            </p>
            <p>
              Last one: {m.last_report ? `${m.last_report.outcome ?? 'sending'}, ${fmtEt(m.last_report.at)}` : 'none yet'}.
              {' '}Rules last checked: {m.rules_last_run ? fmtEt(m.rules_last_run) : 'not yet'}.
            </p>
            <p>
              $100 test: {m.experiment?.status === 'running' ? 'running' : 'not started'}
              {m.experiment && !m.experiment.acceptance_test_passed ? ' (waits for the acceptance run)' : ''}.
            </p>
          </section>

          <section className="space-y-3">
            <h2 className="text-2xl font-semibold">Where the copies went</h2>
            {m.outbox.length === 0 ? <p>Nothing yet.</p> : null}
            <ul className="space-y-2">
              {m.outbox.map((r) => (
                <li key={`${r.destination}:${r.status}`} className="rounded-lg border border-ink/20 bg-white p-3">
                  {DESTINATION_LABEL[r.destination] ?? r.destination}: {r.n} {STATUS_LABEL[r.status] ?? r.status}
                </li>
              ))}
            </ul>
            <p>Google Analytics sending: {ga4Ready ? 'set up' : 'not set up yet (GA4_API_SECRET missing; rows wait up to 72 hours)'}.</p>
          </section>

          <section className="space-y-4">
            <h2 className="text-2xl font-semibold">Google Ads: automatic upload</h2>
            <p>
              Now: <strong>{apiMode ? 'on (the website sends the rows)' : 'off (you upload the file below)'}</strong>.
              {st?.last_change ? ` Last changed ${fmtEt(st.last_change.at)}${st.last_change.detail.by ? ` by ${st.last_change.detail.by}` : ''}.` : ''}
            </p>
            {st ? (
              <p>
                Rows: {Object.entries(st.counts).map(([k, n]) => `${n} ${STATUS_LABEL[k] ?? k}`).join(', ') || 'none yet'}.
                {st.last_sent ? ` Last sent ${fmtEt(st.last_sent.at)} (Google request ${st.last_sent.ref}).` : ''}
                {st.last_error ? ` Last problem: ${st.last_error}.` : ''}
              </p>
            ) : null}
            <div className="rounded-lg border border-ink/20 bg-white p-4 space-y-2">
              <p className="font-semibold">What is sent to Google (policy check of December 30, 2026)</p>
              <p>
                Only the Google click id, which step was reached (for example “Qualified call”), the time, and a value of $0.
                Never a name, phone, email, ZIP code or anything about health, and nothing scrambled (“hashed”) either.
              </p>
              <p>
                Why: Google&apos;s customer data rules treat health information as sensitive and do not allow it for “enhanced
                conversions”, and its personalized-ads rules do not allow customer lists for health. The click id alone is
                allowed. Test leads are never sent. Conversions older than {st?.max_age_days ?? 90} days are not sent (Google
                refuses them).
              </p>
            </div>
            {gads.ready ? (
              <form action={checkGoogleAds}>
                <button type="submit" className="min-h-12 rounded-lg border border-ink/30 px-5 font-semibold">
                  Check the connection (stores nothing)
                </button>
              </form>
            ) : (
              <p>
                Not set up on the website yet. Missing in Vercel: {gads.missing.join(', ')}. Steps: docs/lead-machine/README.md,
                PR-12.
              </p>
            )}
            {apiMode && (st?.counts.dead ?? 0) > 0 ? (
              <form action={replayGoogle}>
                <button type="submit" className="min-h-12 rounded-lg border border-ink/30 px-5 font-semibold">
                  Send the {st?.counts.dead} failed Google Ads rows again
                </button>
              </form>
            ) : null}
            {apiMode ? (
              <form action={setOfflineMode}>
                <input type="hidden" name="mode" value="csv" />
                <button type="submit" className="min-h-12 rounded-lg border border-ink/30 px-5 font-semibold">
                  Turn it off (back to the file)
                </button>
              </form>
            ) : gads.ready && st?.enabled ? (
              <form action={setOfflineMode} className="space-y-4">
                <input type="hidden" name="mode" value="api" />
                <input type="hidden" name="policy_version" value={st.policy_version ?? ''} />
                <p>
                  If you downloaded a file below and uploaded it, mark it as uploaded first, so nothing is counted twice.
                </p>
                <label className="flex min-h-12 items-start gap-3">
                  <input type="checkbox" name="policy" required className="mt-1 size-6 shrink-0" />
                  <span>I read what is sent to Google and want the website to send it.</span>
                </label>
                <button type="submit" className="min-h-12 rounded-lg bg-ink px-6 font-semibold text-cream">
                  Turn on automatic upload
                </button>
              </form>
            ) : null}
          </section>

          <section className="space-y-4">
            <h2 className="text-2xl font-semibold">Meta: qualified calls from Meta ads</h2>
            <p>
              Now: <strong>{mst?.on ? 'on (the website sends them)' : 'off (nothing goes to Meta)'}</strong>.
              {mst ? ` Rows: ${Object.entries(mst.counts).map(([k, n]) => `${n} ${STATUS_LABEL[k] ?? k}`).join(', ') || 'none yet'}.` : ''}
              {mst?.last_sent ? ` Last sent ${fmtEt(mst.last_sent.at)}.` : ''}
              {mst?.last_error ? ` Last problem: ${mst.last_error}.` : ''}
            </p>
            <div className="rounded-lg border border-ink/20 bg-white p-4 space-y-2">
              <p className="font-semibold">What is sent to Meta</p>
              <p>
                Only for people who came from a Meta ad click: the click id, the words “qualified_call”, and the time. Never a
                name, phone, email, ZIP code, anything about health, and nothing scrambled (“hashed”) either. Leads, Scope of
                Appointment and applications are not sent. Test leads are never sent. Calls older than 7 days are not sent
                (Meta refuses them).
              </p>
              <p>
                Meta may treat Medicare insurance as a restricted category and limit what it accepts. So first look at what Meta
                says about the aegissage.com dataset and record it here. If Meta blocks the event, nothing is sent. The event
                name is never changed to hide what it is.
              </p>
            </div>

            <div className="space-y-2">
              <h3 className="text-xl font-semibold">1. The dataset check</h3>
              <p>
                {chk
                  ? `Last check ${fmtEt(chk.recorded_at)}${chk.by ? ` by ${chk.by}` : ''}: ${META_CATEGORY_LABEL[chk.category] ?? chk.category}, ${META_RESTRICTION_LABEL[chk.restriction] ?? chk.restriction}, qualified_call ${chk.qualified_call_accepted ? 'accepted' : 'not accepted'}.${chkUsable ? '' : ' This check does not allow sending (blocked, not accepted, or older than ' + (mst?.check_max_age_days ?? 90) + ' days).'}`
                  : 'No check recorded yet.'}
              </p>
              <p>
                In Meta: Events Manager → the aegissage.com dataset → Settings. Look for any notice about a restricted category
                or limited data, and whether the custom event “qualified_call” is allowed. Then answer:
              </p>
              <form action={recordMetaCheck} className="space-y-4">
                <fieldset className="space-y-2">
                  <legend className="font-semibold">Which category does Meta show?</legend>
                  {Object.entries(META_CATEGORY_LABEL).map(([v, label]) => (
                    <label key={v} className="flex min-h-12 items-center gap-3">
                      <input type="radio" name="category" value={v} required className="size-6 shrink-0" />
                      <span>{label}</span>
                    </label>
                  ))}
                </fieldset>
                <fieldset className="space-y-2">
                  <legend className="font-semibold">What does it say about restrictions?</legend>
                  {Object.entries(META_RESTRICTION_LABEL).map(([v, label]) => (
                    <label key={v} className="flex min-h-12 items-center gap-3">
                      <input type="radio" name="restriction" value={v} required className="size-6 shrink-0" />
                      <span>{label}</span>
                    </label>
                  ))}
                </fieldset>
                <fieldset className="space-y-2">
                  <legend className="font-semibold">Does Meta accept the custom event “qualified_call”?</legend>
                  {[['yes', 'Yes'], ['no', 'No, or not sure']].map(([v, label]) => (
                    <label key={v} className="flex min-h-12 items-center gap-3">
                      <input type="radio" name="accepted" value={v} required className="size-6 shrink-0" />
                      <span>{label}</span>
                    </label>
                  ))}
                </fieldset>
                <button type="submit" className="min-h-12 rounded-lg border border-ink/30 px-5 font-semibold">
                  Save the check
                </button>
              </form>
            </div>

            <div className="space-y-2">
              <h3 className="text-xl font-semibold">2. Sending</h3>
              {meta.ready ? (
                <form action={checkMeta}>
                  <button type="submit" className="min-h-12 rounded-lg border border-ink/30 px-5 font-semibold">
                    Check the connection (sends no event)
                  </button>
                </form>
              ) : (
                <p>
                  Not set up on the website yet. Missing in Vercel: {meta.missing.join(', ')}. Steps: docs/lead-machine/README.md,
                  PR-13.
                </p>
              )}
              {metaTest ? (
                <p>
                  Test mode: META_TEST_EVENT_CODE is set, so every event goes to Events Manager → Test events only and is not
                  counted. Remove it in Vercel when the test is done.
                </p>
              ) : null}
              {mst?.on && (mst.counts.dead ?? 0) > 0 ? (
                <form action={replayMeta}>
                  <button type="submit" className="min-h-12 rounded-lg border border-ink/30 px-5 font-semibold">
                    Send the {mst.counts.dead} failed Meta rows again
                  </button>
                </form>
              ) : null}
              {mst?.enabled ? (
                <form action={setMetaCapi}>
                  <input type="hidden" name="on" value="false" />
                  <button type="submit" className="min-h-12 rounded-lg border border-ink/30 px-5 font-semibold">
                    Turn sending to Meta off
                  </button>
                </form>
              ) : meta.ready && chkUsable ? (
                <form action={setMetaCapi} className="space-y-4">
                  <input type="hidden" name="on" value="true" />
                  <input type="hidden" name="check_version" value={mst?.check_version ?? ''} />
                  <label className="flex min-h-12 items-start gap-3">
                    <input type="checkbox" name="policy" required className="mt-1 size-6 shrink-0" />
                    <span>I read what is sent to Meta and want the website to send it.</span>
                  </label>
                  <button type="submit" className="min-h-12 rounded-lg bg-ink px-6 font-semibold text-cream">
                    Turn sending to Meta on
                  </button>
                </form>
              ) : (
                <p>Sending can be turned on once the website is set up and a current check allows the event.</p>
              )}
            </div>
          </section>

          {apiMode ? null : (
          <section className="space-y-4">
            <h2 className="text-2xl font-semibold">Google Ads upload (file)</h2>
            <p>
              Only leads that came from a Google ad click are listed. The file holds the click id, the step reached and the
              time, nothing about the person. The names in Google Ads must be exactly:{' '}
              {Object.values(OFFLINE_CONVERSION_NAMES).map((n) => `“${n}”`).join(', ')}.
            </p>
            {included.length === 0 ? (
              <p>Nothing waiting.</p>
            ) : (
              <>
                <ul className="space-y-2">
                  {m.offline_pending.slice(0, included.length + skipped).map((r) => (
                    <li key={r.id} className="rounded-lg border border-ink/20 bg-white p-3">
                      {OFFLINE_CONVERSION_NAMES[r.conversion] ?? r.conversion} · {nyTime(r.occurred_at)} · click …{r.gclid.slice(-6)}
                    </li>
                  ))}
                </ul>
                {skipped > 0 ? <p>{skipped} rows cannot be uploaded and are left out of the file.</p> : null}
                <p>
                  <a
                    href={`/admin/conversions/csv?n=${included.length + skipped}`}
                    className="inline-flex min-h-12 items-center rounded-lg bg-ink px-6 font-semibold text-cream"
                  >
                    Download the file ({included.length} rows)
                  </a>
                </p>
                <p>Google Ads → Goals → Conversions → Uploads → upload this file. Then come back and confirm:</p>
                <form action={markOfflineUploaded} className="space-y-4">
                  <input type="hidden" name="ids" value={included.join(',')} />
                  <label className="flex min-h-12 items-start gap-3">
                    <input type="checkbox" name="uploaded" required className="mt-1 size-6 shrink-0" />
                    <span>I uploaded this file in Google Ads.</span>
                  </label>
                  <button type="submit" className="min-h-12 rounded-lg border border-ink/30 px-5 font-semibold">
                    Mark these {included.length} as uploaded
                  </button>
                </form>
              </>
            )}
          </section>
          )}

          {deadGa4 ? (
            <section className="space-y-3">
              <h2 className="text-2xl font-semibold">Failed Google Analytics sends</h2>
              <p>
                {deadGa4.n} could not be sent. Last error: {deadGa4.last_error ?? '-'}. Leads and calls are safe in the
                database; only the analytics copy is missing.
              </p>
              <form action={replayGa4}>
                <button type="submit" className="min-h-12 rounded-lg border border-ink/30 px-5 font-semibold">
                  Send them again
                </button>
              </form>
            </section>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
