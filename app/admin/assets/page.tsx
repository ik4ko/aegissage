import Link from 'next/link';
import { requireAdmin } from '@/lib/lp/admin-auth';
import { FORMAT_LABEL, STATUS_TEXT, type Format } from '@/lib/lp/creative-forms';
import type { AssetRow } from './types';

/**
 * Creative registry (spec §7, PR-11). Each creative with its newest version:
 * status, whether it passed the linter, and the numbers pulled back so far.
 */
export default async function Assets() {
  const { supabase } = await requireAdmin();
  const { data, error } = await supabase.schema('lp').rpc('agent_assets');
  const rows = ((data ?? []) as AssetRow[]).filter((r) => r.newest);
  const order = ['linted', 'live', 'paused', 'approved', 'draft', 'killed', 'retired'];
  rows.sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status) || b.created_at.localeCompare(a.created_at));

  return (
    <div className="space-y-8">
      <p><Link href="/admin" className="text-ember-deep underline underline-offset-4">← Agent tools</Link></p>
      <h1 className="font-display text-3xl">Ads and creatives</h1>
      <p>
        Every ad, post, page, email and script is checked here before it is used. Approve only what passed. Publishing on
        Facebook, Google or anywhere else stays a manual step you do yourself.
      </p>
      <p>
        <Link href="/admin/assets/new" className="inline-flex min-h-12 items-center rounded-lg bg-ink px-6 font-semibold text-cream">
          New creative
        </Link>
      </p>
      {error ? <p role="alert">Could not load: {error.message}</p> : null}
      {rows.length === 0 && !error ? <p>No creatives yet.</p> : null}
      <ul className="space-y-4">
        {rows.map((r) => (
          <li key={r.asset_id} className="rounded-xl border border-ink/20 bg-white p-5">
            <Link href={`/admin/assets/${r.asset_id}`} className="text-xl font-semibold text-ember-deep underline underline-offset-4">
              {r.asset_id}
            </Link>
            <p>
              v{r.version} · {FORMAT_LABEL[r.format as Format] ?? r.asset_type} · {r.language.toUpperCase()} ·{' '}
              <span className="font-semibold">{STATUS_TEXT[r.status] ?? r.status}</span>
            </p>
            {r.impressions > 0 || r.spend > 0 || r.lead_submitted > 0 ? (
              <p className="text-base text-ink-soft">
                ${Number(r.spend).toFixed(2)} spent · {r.impressions} views · {r.lead_submitted} requests · {r.lead_qualified} qualified
                · {r.qualified_call} qualified calls
              </p>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
