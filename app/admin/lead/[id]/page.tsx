import { randomUUID } from 'node:crypto';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { requireAdmin } from '@/lib/lp/admin-auth';
import { NEED_LABEL, PURPOSE_LABEL, fmtEt, formatUsPhone, gateText } from '@/lib/lp/admin-labels';
import { CallButton } from './call-button';
import { stopContact } from './actions';
import { Records, type LeadRecords } from './records';
import { formErrorText, isoToEtLocal } from '@/lib/lp/agent-forms';

type LeadView = {
  lead: {
    id: string; created_at: string; full_name: string | null; phone: string | null; email: string | null;
    zip: string; state: string | null; part_ab: string; turning_65: boolean; need_category: string;
    language: string; source_channel: string; grade: string | null; fraud_score: number; fraud_flags: string[];
    geo_in_scope: boolean; duplicate_of: string | null; is_test: boolean; status: string;
  };
  consent: { kind: string; channels: string[]; captured_at: string; source: string }[];
  touches: { at: string; channel: string; purpose: string; outcome: string | null; provider: string | null; reason: string | null }[];
  attribution: { utm_source: string | null; utm_campaign: string | null; self_reported_source: string | null } | null;
  call: { purpose: string; gate: { allowed: boolean; reason: string } };
};

const PART_AB: Record<string, string> = { yes: 'Yes', no: 'No', not_sure: 'Not sure' };
const MESSAGES: Record<string, string> = {
  'stopped-all': 'Done. No calls, texts or emails to this person from now on.',
  'stopped-email': 'Done. No more emails to this person.',
  'stopped-call': 'Done. No more calls to this person.',
  call: 'Call saved.',
  'call-qc': 'Call saved. Counted as a qualified call.',
  soa: 'Scope of Appointment saved. You can now log the recorded-line call.',
  enrollment: 'Application saved.',
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Where the push notification lands (spec §6.2). Signed-in agent with TOTP
 * only; the data comes from lp.agent_lead(), which checks the same thing.
 */
export default async function LeadPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ ok?: string; e?: string; fe?: string }>;
}) {
  const { supabase } = await requireAdmin();
  const { id } = await params;
  const sp = await searchParams;
  if (!UUID.test(id)) notFound();
  const { data, error } = await supabase.schema('lp').rpc('agent_lead', { p_lead: id });
  if (error) return <p role="alert">Could not load this lead: {error.message}</p>;
  if (!data) notFound();
  const v = data as LeadView;
  const rec = await supabase.schema('lp').rpc('agent_lead_records', { p_lead: id });
  const records = (rec.data ?? { calls: [], soas: [], enrollments: [], events: [] }) as LeadRecords;
  const l = v.lead;
  const lastGrant = [...v.consent].reverse().find((c) => c.kind === 'grant');

  return (
    <div className="space-y-8">
      <p>
        <Link href="/admin/queue" className="text-ember-deep underline underline-offset-4">
          ← Callback list
        </Link>
      </p>

      {sp.ok && MESSAGES[sp.ok] ? <p role="status" className="rounded-lg bg-white p-4 font-semibold">{MESSAGES[sp.ok]}</p> : null}
      {sp.fe ? (
        <p role="alert" className="rounded-lg bg-white p-4 font-semibold text-ember-deep">
          Not saved. {formErrorText(sp.fe)}
        </p>
      ) : null}
      {sp.e ? (
        <p role="alert" className="rounded-lg bg-white p-4 font-semibold text-ember-deep">
          {sp.e === 'confirm' ? 'Tick the box to confirm first.' : 'That did not go through. Nothing was changed.'}
        </p>
      ) : null}

      <header className="space-y-1">
        <p className="text-base font-semibold uppercase tracking-wide text-ink-soft">
          {l.is_test ? 'TEST LEAD · ' : ''}Grade {l.grade ?? '—'} · {NEED_LABEL[l.need_category] ?? l.need_category}
        </p>
        <h1 className="font-display text-3xl">{l.full_name || 'No name given'}</h1>
        <p className="text-2xl">{formatUsPhone(l.phone)}</p>
        <p>Sent {fmtEt(l.created_at)}</p>
      </header>

      <CallButton leadId={l.id} allowed={v.call.gate.allowed} reason={v.call.gate.reason} />
      <p className="text-base text-ink-soft">
        After the call, nothing about plans on this line: get the Scope of Appointment and move to the recorded line.
      </p>

      <section className="space-y-2">
        <h2 className="font-display text-2xl">What they told us</h2>
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2">
          <dt className="font-semibold">Parts A and B</dt><dd>{PART_AB[l.part_ab] ?? l.part_ab}</dd>
          <dt className="font-semibold">Turning 65</dt><dd>{l.turning_65 ? 'Yes' : 'No'}</dd>
          <dt className="font-semibold">ZIP</dt><dd>{l.zip} ({l.state ?? '—'}){l.geo_in_scope ? '' : ' · outside the area'}</dd>
          <dt className="font-semibold">Email</dt><dd className="break-all">{l.email ?? '—'}</dd>
          <dt className="font-semibold">Language</dt><dd>{l.language.toUpperCase()}</dd>
          <dt className="font-semibold">Allowed</dt><dd>{lastGrant ? lastGrant.channels.join(', ') : 'nothing'}</dd>
          <dt className="font-semibold">Came from</dt>
          <dd>
            {v.attribution?.self_reported_source ?? l.source_channel}
            {v.attribution?.utm_campaign ? ` · ${v.attribution.utm_campaign}` : ''}
          </dd>
          {l.duplicate_of ? (<><dt className="font-semibold">Duplicate</dt><dd><Link className="underline" href={`/admin/lead/${l.duplicate_of}`}>first request</Link></dd></>) : null}
          {l.fraud_score > 0 ? (<><dt className="font-semibold">Fraud check</dt><dd>{l.fraud_score} ({l.fraud_flags.join(', ')})</dd></>) : null}
        </dl>
      </section>

      <section className="space-y-2">
        <h2 className="font-display text-2xl">Contact so far</h2>
        {v.touches.length === 0 ? <p>None yet.</p> : (
          <ul className="space-y-1">
            {v.touches.map((t, i) => (
              <li key={i}>
                {fmtEt(t.at)} · {PURPOSE_LABEL[t.purpose] ?? t.purpose}
                {t.provider ? ` (${t.provider})` : ''} · {t.outcome ?? 'tapped'}
                {t.outcome === 'blocked' ? ` — ${gateText(t.reason)}` : ''}
              </li>
            ))}
          </ul>
        )}
      </section>

      {rec.error ? (
        <p role="alert">Could not load calls and applications: {rec.error.message}</p>
      ) : (
        <Records
          leadId={l.id}
          records={records}
          keys={{ call: randomUUID(), soa: randomUUID(), enrollment: randomUUID() }}
          nowEt={isoToEtLocal(new Date())}
          defaultAb="not_asked"
          defaultZip={l.geo_in_scope ? 'yes' : 'no'}
        />
      )}

      <section className="space-y-4 rounded-xl border border-ink/20 bg-white p-5">
        <h2 className="font-display text-2xl">They asked to stop</h2>
        <p>Use this when the person says stop on the phone, replies &quot;stop&quot; to an email, or it is a wrong number. It cannot be undone here; only a new request from them restarts contact.</p>
        <form action={stopContact} className="space-y-3">
          <input type="hidden" name="lead" value={l.id} />
          <label className="flex min-h-12 items-start gap-3">
            <input type="checkbox" name="confirm" required className="mt-1 size-6 shrink-0" />
            <span>I confirm this person asked to stop (or it is a wrong number).</span>
          </label>
          <div className="flex flex-wrap gap-3">
            <button name="channel" value="all" className="min-h-12 rounded-lg border border-ink/30 px-5 font-semibold">
              Stop all contact
            </button>
            <button name="channel" value="email" className="min-h-12 rounded-lg border border-ink/30 px-5 font-semibold">
              Stop emails only
            </button>
          </div>
          <label className="flex min-h-12 items-center gap-3">
            <span>Why:</span>
            <select name="reason" defaultValue="verbal_request" className="min-h-12 rounded-lg border border-ink/30 px-3">
              <option value="verbal_request">They said stop</option>
              <option value="unsubscribe">Replied stop to an email</option>
              <option value="wrong_number">Wrong number</option>
            </select>
          </label>
        </form>
      </section>
    </div>
  );
}
