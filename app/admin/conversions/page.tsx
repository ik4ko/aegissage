import Link from 'next/link';
import { requireAdmin } from '@/lib/lp/admin-auth';
import { fmtEt } from '@/lib/lp/admin-labels';
import { DESTINATION_LABEL, STATUS_LABEL, type AgentMeasurement } from '@/lib/lp/measure-admin';
import { ga4Config } from '@/lib/lp/measure-run';
import { OFFLINE_CONVERSION_NAMES, buildOfflineCsv, nyTime } from '@/lib/lp/offline-csv';
import { markOfflineUploaded, replayGa4 } from './actions';

export const dynamic = 'force-dynamic';

const ERRORS: Record<string, string> = {
  unticked: 'Tick the box to confirm you uploaded the file in Google Ads.',
  failed: 'That did not go through. Nothing was changed.',
};

/**
 * Where measurement copies go (spec §4): Google Analytics (sent by the
 * server), Google Ads (a CSV you upload by hand until PR-12), and the daily
 * report. Counts and click ids only; no names, phones or emails here.
 */
export default async function Conversions({ searchParams }: { searchParams: Promise<{ ok?: string; e?: string; n?: string }> }) {
  const { supabase } = await requireAdmin();
  const sp = await searchParams;
  const { data, error } = await supabase.schema('lp').rpc('agent_measurement');
  const m = (data ?? null) as AgentMeasurement | null;
  const { included, skipped } = buildOfflineCsv(m?.offline_pending ?? []);
  const deadGa4 = m?.dead.find((d) => d.destination === 'ga4');
  const ga4Ready = Boolean(ga4Config());

  return (
    <div className="space-y-8">
      <p>
        <Link href="/admin" className="text-ember-deep underline underline-offset-4">← Agent tools</Link>
      </p>
      <h1 className="font-display text-3xl">Conversions and daily report</h1>

      {sp.ok === 'marked' ? <p role="status" className="rounded-lg bg-white p-4 font-semibold">Marked {sp.n} rows as uploaded.</p> : null}
      {sp.ok === 'replayed' ? <p role="status" className="rounded-lg bg-white p-4 font-semibold">{sp.n} Google Analytics sends will be tried again within 5 minutes.</p> : null}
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
            <h2 className="text-2xl font-semibold">Google Ads upload</h2>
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
