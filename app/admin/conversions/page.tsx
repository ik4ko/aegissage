import Link from 'next/link';
import { requireAdmin } from '@/lib/lp/admin-auth';
import { fmtEt } from '@/lib/lp/admin-labels';
import { DESTINATION_LABEL, STATUS_LABEL, type AgentMeasurement } from '@/lib/lp/measure-admin';
import { ga4Config } from '@/lib/lp/measure-run';
import { OFFLINE_CONVERSION_NAMES, buildOfflineCsv, nyTime } from '@/lib/lp/offline-csv';
import { googleAdsReadiness } from '@/lib/lp/google-ads-run';
import { checkGoogleAds, markOfflineUploaded, replayGa4, replayGoogle, setOfflineMode } from './actions';

export const dynamic = 'force-dynamic';

const ERRORS: Record<string, string> = {
  unticked: 'Tick the box to confirm you uploaded the file in Google Ads.',
  failed: 'That did not go through. Nothing was changed.',
  policy: 'Tick the box to confirm you read the note about what is sent to Google.',
  notready: 'The Google Ads account is not set up on the website yet (see the list below). Nothing was changed.',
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
  searchParams: Promise<{ ok?: string; e?: string; n?: string; check?: string; why?: string }>;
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
