import Link from 'next/link';
import { requireAdmin } from '@/lib/lp/admin-auth';
import { NEED_LABEL, fmtEt, gateText } from '@/lib/lp/admin-labels';

type Row = {
  id: string; grade: string | null; created_at: string; need_category: string; zip3: string; first_name: string;
  is_test: boolean; status: string; attempts: number; gate: { allowed: boolean; reason: string };
};

/** Callback list (spec §6.3): A before B before C, then oldest first. Last 14 days, open leads only. */
export default async function Queue() {
  const { supabase } = await requireAdmin();
  const { data, error } = await supabase.schema('lp').rpc('agent_queue');
  const rows = (data ?? []) as Row[];
  return (
    <div className="space-y-8">
      <p>
        <Link href="/admin" className="text-ember-deep underline underline-offset-4">← Agent tools</Link>
      </p>
      <h1 className="font-display text-3xl">Callback list</h1>
      {error ? <p role="alert">Could not load the list: {error.message}</p> : null}
      {rows.length === 0 && !error ? <p>Nobody waiting.</p> : null}
      <ul className="space-y-3">
        {rows.map((r) => (
          <li key={r.id}>
            <Link href={`/admin/lead/${r.id}`} className="block min-h-12 rounded-xl border border-ink/20 bg-white p-4">
              <span className="text-xl font-semibold">
                {r.is_test ? 'TEST · ' : ''}{r.grade ?? '—'} · {r.first_name || 'No name'} · {NEED_LABEL[r.need_category] ?? r.need_category}
              </span>
              <span className="block">
                {r.zip3} · {fmtEt(r.created_at)} · calls: {r.attempts}
              </span>
              <span className={`block ${r.gate.allowed ? '' : 'font-semibold text-ember-deep'}`}>
                {r.gate.allowed ? 'Can call now' : gateText(r.gate.reason)}
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
