import Link from 'next/link';
import { requireAdmin } from '@/lib/lp/admin-auth';
import { fmtEt } from '@/lib/lp/admin-labels';
import { CURRENT_AUTO_ACK, autoAckSha256, renderAutoAck } from '@/lib/lp/auto-ack';
import { approveAutoAck, disableAutoAck } from './actions';

type Status = { enabled: boolean; template_id: string | null; template_sha256: string | null; approved_by: string | null; approved_at: string | null };

const ERRORS: Record<string, string> = {
  unread: 'Tick the box to confirm you read the full email.',
  changed: 'The wording changed after this page loaded. Read it again below.',
  failed: 'That did not go through. Nothing was changed.',
};

/**
 * The auto-reply is the only message sent to a person without you pressing a
 * button (spec §6, G5). It stays off until you approve this exact wording.
 */
export default async function AutoReply({ searchParams }: { searchParams: Promise<{ ok?: string; e?: string }> }) {
  const { supabase } = await requireAdmin();
  const sp = await searchParams;
  const { data } = await supabase.schema('lp').rpc('agent_auto_ack_status');
  const s = (data ?? { enabled: false }) as Status;
  const sha = autoAckSha256();
  const live = s.enabled && s.template_sha256 === sha;
  const now = new Date();
  const sample = renderAutoAck({ full_name: 'Mary Example', channels: ['call', 'email'], staffed_now: true, callback_at: null }, now);
  const sampleClosed = renderAutoAck(
    { full_name: 'Mary Example', channels: ['call', 'email'], staffed_now: false, callback_at: new Date(now.getTime() + 864e5).toISOString() },
    now,
  );

  return (
    <div className="space-y-8">
      <p>
        <Link href="/admin" className="text-ember-deep underline underline-offset-4">← Agent tools</Link>
      </p>
      <h1 className="font-display text-3xl">Auto-reply email</h1>
      <p>
        When someone sends the form and ticks the email box, this email can go out within seconds, day or night. It only
        says the request arrived and when you will reach out. Nothing goes out until you approve it here. Any change to
        the wording turns it off until you approve again.
      </p>

      {sp.ok === 'on' ? <p role="status" className="rounded-lg bg-white p-4 font-semibold">The auto-reply is on.</p> : null}
      {sp.ok === 'off' ? <p role="status" className="rounded-lg bg-white p-4 font-semibold">The auto-reply is off.</p> : null}
      {sp.e ? <p role="alert" className="rounded-lg bg-white p-4 font-semibold text-ember-deep">{ERRORS[sp.e] ?? ERRORS.failed}</p> : null}

      <p className="text-xl font-semibold">
        Status: {live ? `ON (approved by ${s.approved_by}, ${s.approved_at ? fmtEt(s.approved_at) : ''})` : s.enabled ? 'OFF (the wording changed since you approved it)' : 'OFF'}
      </p>

      <article className="space-y-3 rounded-xl border border-ink/20 bg-white p-5">
        <h2 className="text-xl font-semibold">Subject: {sample.subject}</h2>
        <div className="whitespace-pre-wrap leading-relaxed">{sample.text}</div>
      </article>
      <p>
        After hours, the line under the first paragraph reads instead: <q>{sampleClosed.text.split('\n')[4]}</q>. If they
        did not tick the call box, it says you will reply by email.
      </p>
      <p className="break-all text-base text-ink-soft">{CURRENT_AUTO_ACK.id} · sha256 {sha}</p>

      {live ? (
        <form action={disableAutoAck}>
          <button type="submit" className="min-h-12 rounded-lg border border-ink/30 px-5 font-semibold">Turn the auto-reply off</button>
        </form>
      ) : (
        <form action={approveAutoAck} className="space-y-4">
          <input type="hidden" name="id" value={CURRENT_AUTO_ACK.id} />
          <input type="hidden" name="sha256" value={sha} />
          <label className="flex min-h-12 items-start gap-3">
            <input type="checkbox" name="read" required className="mt-1 size-6 shrink-0" />
            <span>I read this exact email and approve it as the automatic reply.</span>
          </label>
          <button type="submit" className="min-h-12 rounded-lg bg-ink px-6 font-semibold text-cream">Approve and turn on</button>
        </form>
      )}
    </div>
  );
}
