import { redirect } from 'next/navigation';
import { checkAdmin } from '@/lib/lp/admin-auth';
import { sendAdminLink } from './actions';

const MESSAGES: Record<string, string> = {
  sent: 'If that address belongs to the agent account, a link is on its way. Open it on this device.',
  'not-admin': 'That account is not on the agent list.',
  'link-failed': 'That link did not work or has expired. Ask for a new one.',
  invalid: 'Enter a full email address.',
};

export default async function AdminLogin({ searchParams }: { searchParams: Promise<{ e?: string; sent?: string }> }) {
  const gate = await checkAdmin();
  if (gate.state === 'ok') redirect('/admin');
  if (gate.state === 'needs-totp') redirect('/admin/verify');

  const params = await searchParams;
  const note = params.sent ? MESSAGES.sent : params.e ? MESSAGES[params.e] : null;

  return (
    <div className="space-y-6">
      <h1 className="font-display text-3xl">Agent tools</h1>
      {gate.state === 'unconfigured' ? (
        <p role="alert">Supabase is not configured for this deployment.</p>
      ) : (
        <>
          <p>For Erekle only. Enter your email to get a one-time link, then the 6-digit code from your authenticator app.</p>
          {note ? (
            <p role="status" className="rounded-lg bg-white p-4 font-semibold">
              {note}
            </p>
          ) : null}
          <form action={sendAdminLink} className="space-y-4">
            <label htmlFor="email" className="block font-semibold">
              Email
            </label>
            <input
              id="email"
              name="email"
              type="email"
              autoComplete="email"
              required
              className="min-h-12 w-full rounded-lg border border-ink/40 bg-white px-4"
            />
            <button type="submit" className="min-h-12 rounded-lg bg-ink px-6 font-semibold text-cream">
              Email me a link
            </button>
          </form>
        </>
      )}
    </div>
  );
}
