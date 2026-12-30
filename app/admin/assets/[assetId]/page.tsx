import Link from 'next/link';
import { notFound } from 'next/navigation';
import { requireAdmin } from '@/lib/lp/admin-auth';
import { fmtEt } from '@/lib/lp/admin-labels';
import { assetErrorText, FORMAT_LABEL, PLATFORM_LABEL, PLATFORMS, STATUS_TEXT, type Format } from '@/lib/lp/creative-forms';
import { approveAsset, setAssetStatus } from '../actions';
import { Findings } from '../findings';
import type { AssetRow } from '../types';

const choice = 'flex min-h-12 items-start gap-3';
const box = 'mt-1 size-6 shrink-0';
const btn = 'min-h-12 rounded-lg px-5 font-semibold';

const EXTRA_ERRORS: Record<string, string> = {
  unread: 'Tick the box to confirm you read the full text.',
  confirm: 'Tick the box to confirm. Stopped or retired creatives never come back.',
};

/** One creative: every version, its check results, approval (G1/G4) and status. */
export default async function AssetPage({
  params, searchParams,
}: {
  params: Promise<{ assetId: string }>; searchParams: Promise<{ ok?: string; e?: string }>;
}) {
  const { supabase } = await requireAdmin();
  const { assetId } = await params;
  const { ok, e } = await searchParams;
  if (!/^[A-Za-z0-9-]{1,80}$/.test(assetId)) notFound();
  const { data, error } = await supabase.schema('lp').rpc('agent_assets');
  const versions = ((data ?? []) as AssetRow[]).filter((r) => r.asset_id === assetId).sort((a, b) => b.version - a.version);
  if (!error && versions.length === 0) notFound();

  return (
    <div className="space-y-8">
      <p><Link href="/admin/assets" className="text-ember-deep underline underline-offset-4">← Ads and creatives</Link></p>
      <h1 className="break-all font-display text-3xl">{assetId}</h1>
      {ok ? <p role="status" className="rounded-lg bg-white p-4 font-semibold">Done: {ok.replace(/-/g, ' ')}.</p> : null}
      {e ? <p role="alert" className="rounded-lg bg-white p-4 font-semibold text-ember-deep">{EXTRA_ERRORS[e] ?? assetErrorText(e)}</p> : null}
      {error ? <p role="alert">Could not load: {error.message}</p> : null}
      <p>
        <Link href={`/admin/assets/new?from=${assetId}`} className="inline-flex min-h-12 items-center rounded-lg border border-ink/40 px-5 font-semibold">
          Make a new version
        </Link>
      </p>

      {versions.map((r) => (
        <article key={r.version} className="space-y-4 rounded-xl border border-ink/20 bg-white p-5">
          <h2 className="text-2xl font-semibold">
            Version {r.version}{r.newest ? ' (newest)' : ''}
          </h2>
          <p>
            {FORMAT_LABEL[r.format as Format] ?? r.asset_type} · {r.language.toUpperCase()} ·{' '}
            <span className="font-semibold">{STATUS_TEXT[r.status] ?? r.status}</span>
          </p>
          <p className="text-base text-ink-soft">
            Saved {fmtEt(r.created_at)}{r.created_by ? ` by ${r.created_by}` : ''}
            {r.approved_at ? ` · approved ${fmtEt(r.approved_at)} by ${r.approved_by}` : ''}
            {r.carrier_approval !== 'NONE' ? ` · carrier approval ${r.carrier_approval}${r.carrier_approval_id ? ` (${r.carrier_approval_id})` : ''}` : ''}
            {r.platforms.length ? ` · runs on ${r.platforms.map((p) => PLATFORM_LABEL[p] ?? p).join(', ')}` : ''}
            {r.live_from ? ` · live from ${r.live_from}${r.live_until ? ` to ${r.live_until}` : ''}` : ''}
          </p>

          <details open={r.newest}>
            <summary className="min-h-12 cursor-pointer font-semibold">The text</summary>
            <div className="mt-2 space-y-3">
              <div className="whitespace-pre-wrap leading-relaxed">{r.content?.copy}</div>
              {r.content?.captions?.length ? (
                <div><p className="font-semibold">Captions</p><ul>{r.content.captions.map((c, i) => <li key={i}>{c}</li>)}</ul></div>
              ) : null}
              {r.content?.end_card ? (
                <div><p className="font-semibold">End card / footer</p><p className="whitespace-pre-wrap">{r.content.end_card}</p></div>
              ) : null}
              {r.content?.form_html ? (
                <div><p className="font-semibold">Form markup</p><pre className="overflow-x-auto whitespace-pre-wrap text-base">{r.content.form_html}</pre></div>
              ) : null}
              <p className="break-all text-base text-ink-soft">sha256 {r.content_sha256}</p>
            </div>
          </details>

          <Findings lint={r.lint} />

          {r.status === 'linted' && r.newest ? (
            <form action={approveAsset} className="space-y-3 border-t border-ink/10 pt-4">
              <input type="hidden" name="asset" value={r.asset_id} />
              <input type="hidden" name="version" value={r.version} />
              <input type="hidden" name="sha256" value={r.content_sha256} />
              <label className={choice}>
                <input type="checkbox" name="read" required className={box} />
                <span>
                  I read this exact text and approve it{r.lint.needs_carrier_approval ? ', and the carrier approved it in writing' : ''}.
                </span>
              </label>
              <button type="submit" className={`${btn} bg-ink text-cream`}>Approve version {r.version}</button>
            </form>
          ) : null}

          {r.status === 'approved' || r.status === 'paused' ? (
            <form action={setAssetStatus} className="space-y-3 border-t border-ink/10 pt-4">
              <input type="hidden" name="asset" value={r.asset_id} />
              <input type="hidden" name="version" value={r.version} />
              <input type="hidden" name="to" value="live" />
              <p className="font-semibold">Mark as live after you publish it by hand. Where does it run?</p>
              <div className="grid gap-x-6 sm:grid-cols-2">
                {PLATFORMS.map((p) => (
                  <label key={p} className={choice}>
                    <input type="checkbox" name="platform" value={p} defaultChecked={r.platforms.includes(p)} className={box} />
                    <span>{PLATFORM_LABEL[p]}</span>
                  </label>
                ))}
              </div>
              {r.lint.ma_switch ? (
                <p className="text-base">This one asks people to switch plans: it cannot go live from January 1 to March 31.</p>
              ) : null}
              <button type="submit" className={`${btn} bg-ink text-cream`}>Mark live</button>
            </form>
          ) : null}

          {r.status === 'live' ? (
            <form action={setAssetStatus} className="border-t border-ink/10 pt-4">
              <input type="hidden" name="asset" value={r.asset_id} />
              <input type="hidden" name="version" value={r.version} />
              <input type="hidden" name="to" value="paused" />
              <button type="submit" className={`${btn} border border-ink/40`}>Mark paused</button>
            </form>
          ) : null}

          {r.status !== 'retired' ? (
            <details className="border-t border-ink/10 pt-4">
              <summary className="min-h-12 cursor-pointer font-semibold">Stop for good or retire</summary>
              <form action={setAssetStatus} className="mt-3 space-y-3">
                <input type="hidden" name="asset" value={r.asset_id} />
                <input type="hidden" name="version" value={r.version} />
                <fieldset className="space-y-1">
                  {['approved', 'live', 'paused'].includes(r.status) ? (
                    <label className={choice}><input type="radio" name="to" value="killed" required className={box} /><span>Stopped for good (it did not work)</span></label>
                  ) : null}
                  <label className={choice}><input type="radio" name="to" value="retired" required className={box} /><span>Retired (no longer used)</span></label>
                </fieldset>
                <label className={choice}>
                  <input type="checkbox" name="confirm" required className={box} />
                  <span>I understand this version never comes back. A change means a new version.</span>
                </label>
                <button type="submit" className={`${btn} border border-ember-deep/60`}>Confirm</button>
              </form>
            </details>
          ) : null}

          {r.impressions > 0 || r.spend > 0 ? (
            <p className="text-base">
              ${Number(r.spend).toFixed(2)} spent · {r.impressions} views · {r.lead_submitted} requests · {r.lead_qualified} qualified ·{' '}
              {r.qualified_call} qualified calls · {r.enrollment} enrollments
            </p>
          ) : null}
        </article>
      ))}
    </div>
  );
}
