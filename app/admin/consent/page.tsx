import { createHash } from 'node:crypto';
import Link from 'next/link';
import { requireAdmin } from '@/lib/lp/admin-auth';
import { LP_CONSENT_TEXT_VERSIONS, renderConsentText } from '@/lib/lp/consent-text';
import { approveConsentText } from './actions';

type Row = {
  id: string;
  language: string;
  rendered_text: string;
  sha256: string;
  channels: string[];
  approved_by: string | null;
  approved_at: string | null;
  created_at: string;
  legacy: boolean;
};

const ERRORS: Record<string, string> = {
  changed: 'The wording changed after this page loaded. Read it again below before approving.',
  approved: 'That wording was already approved. It is frozen and cannot be changed.',
  unread: 'Tick the box to confirm you read the full wording.',
  failed: 'The approval did not go through. Nothing was changed.',
};

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
const codeHashes = new Map(LP_CONSENT_TEXT_VERSIONS.map((v) => [v.id, sha256(renderConsentText(v))]));
const fmt = (iso: string) =>
  new Date(iso).toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'short' }) + ' ET';

/**
 * G2 (spec §1, §12): the agent reads the exact consent wording and approves
 * it. Approval stores who, when and the sha256, and freezes the row.
 */
export default async function ConsentApprovals({
  searchParams,
}: {
  searchParams: Promise<{ ok?: string; e?: string }>;
}) {
  const { supabase } = await requireAdmin();
  const params = await searchParams;
  const { data, error } = await supabase
    .schema('lp')
    .from('consent_text_versions')
    .select('id, language, rendered_text, sha256, channels, approved_by, approved_at, created_at, legacy')
    .eq('legacy', false)
    .order('created_at', { ascending: false });

  const rows = (data ?? []) as Row[];
  const drafts = rows.filter((r) => !r.approved_at);
  const approved = rows.filter((r) => r.approved_at);

  return (
    <div className="space-y-10">
      <p>
        <Link href="/admin" className="text-ember-deep underline underline-offset-4">
          ← Agent tools
        </Link>
      </p>
      <h1 className="font-display text-3xl">Consent wording</h1>
      <p>
        This is the exact text people see next to the three unchecked boxes (call, text, email) on the lead form. A form
        can record permission only against wording you approved here. Once approved, the wording can never be edited; a
        change means a new version.
      </p>

      {params.ok ? (
        <p role="status" className="rounded-lg bg-white p-4 font-semibold">
          Approved {params.ok}. It is now frozen.
        </p>
      ) : null}
      {params.e ? (
        <p role="alert" className="rounded-lg bg-white p-4 font-semibold text-ember-deep">
          {ERRORS[params.e] ?? ERRORS.failed}
        </p>
      ) : null}
      {error ? <p role="alert">Could not load the wording: {error.message}</p> : null}

      <section className="space-y-6">
        <h2 className="font-display text-2xl">Waiting for your approval</h2>
        {drafts.length === 0 ? <p>Nothing waiting.</p> : null}
        {drafts.map((r) => {
          const matchesSite = codeHashes.get(r.id) === r.sha256;
          return (
            <article key={r.id} className="space-y-4 rounded-xl border border-ink/20 bg-white p-5">
              <h3 className="text-xl font-semibold">
                {r.id} <span className="font-normal">({r.language.toUpperCase()}, boxes: {r.channels.join(', ')})</span>
              </h3>
              <div className="whitespace-pre-wrap leading-relaxed">{r.rendered_text}</div>
              <p className="break-all text-base text-ink-soft">sha256 {r.sha256}</p>
              {matchesSite ? (
                <form action={approveConsentText} className="space-y-4">
                  <input type="hidden" name="id" value={r.id} />
                  <input type="hidden" name="sha256" value={r.sha256} />
                  <label className="flex min-h-12 items-start gap-3">
                    <input type="checkbox" name="read" required className="mt-1 size-6 shrink-0" />
                    <span>I read this exact wording and approve it as the consent text for the lead form.</span>
                  </label>
                  <button type="submit" className="min-h-12 rounded-lg bg-ink px-6 font-semibold text-cream">
                    Approve {r.id}
                  </button>
                </form>
              ) : (
                <p role="alert" className="font-semibold text-ember-deep">
                  This wording does not match the site code, so the form could not use it. Do not approve; ask for a
                  fix.
                </p>
              )}
            </article>
          );
        })}
      </section>

      <section className="space-y-6">
        <h2 className="font-display text-2xl">Approved (frozen)</h2>
        {approved.length === 0 ? <p>None yet.</p> : null}
        {approved.map((r) => (
          <details key={r.id} className="rounded-xl border border-ink/20 bg-white p-5">
            <summary className="min-h-12 cursor-pointer text-xl font-semibold">
              {r.id} — approved by {r.approved_by}, {fmt(r.approved_at!)}
            </summary>
            <div className="mt-4 whitespace-pre-wrap leading-relaxed">{r.rendered_text}</div>
            <p className="mt-3 break-all text-base text-ink-soft">sha256 {r.sha256}</p>
          </details>
        ))}
      </section>
    </div>
  );
}
