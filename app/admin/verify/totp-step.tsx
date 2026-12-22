'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { createBrowserClient } from '@supabase/ssr';

type Phase =
  | { kind: 'loading' }
  | { kind: 'enroll'; factorId: string; qr: string; secret: string }
  | { kind: 'challenge'; factorId: string }
  | { kind: 'error'; message: string };

function client() {
  return createBrowserClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!);
}

/**
 * Second step of agent access (spec §12: magic link + TOTP). First visit
 * sets up an authenticator app from a QR code; after that it asks for the
 * current 6-digit code. Success raises the session to aal2, which is what
 * lp.is_admin() requires in the database.
 */
export function TotpStep() {
  const router = useRouter();
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const sb = client();
      const { data, error } = await sb.auth.mfa.listFactors();
      if (cancelled) return;
      if (error) return setPhase({ kind: 'error', message: error.message });
      const verified = data.totp[0];
      if (verified) return setPhase({ kind: 'challenge', factorId: verified.id });
      // Clear half-finished setups so a fresh QR code can be made.
      for (const f of data.all.filter((f) => f.factor_type === 'totp' && f.status !== 'verified')) {
        await sb.auth.mfa.unenroll({ factorId: f.id });
      }
      const enrolled = await sb.auth.mfa.enroll({ factorType: 'totp', friendlyName: 'Aegis Sage agent tools' });
      if (cancelled) return;
      if (enrolled.error) return setPhase({ kind: 'error', message: enrolled.error.message });
      setPhase({
        kind: 'enroll',
        factorId: enrolled.data.id,
        qr: enrolled.data.totp.qr_code,
        secret: enrolled.data.totp.secret,
      });
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (phase.kind !== 'enroll' && phase.kind !== 'challenge') return;
    setBusy(true);
    setNote(null);
    const { error } = await client().auth.mfa.challengeAndVerify({ factorId: phase.factorId, code: code.trim() });
    setBusy(false);
    if (error) {
      setNote('That code did not match. Wait for the next code and try again.');
      return;
    }
    router.replace('/admin');
    router.refresh();
  }

  if (phase.kind === 'loading') return <p role="status">Loading…</p>;
  if (phase.kind === 'error') return <p role="alert">Could not start this step: {phase.message}</p>;

  return (
    <form onSubmit={submit} className="space-y-5">
      {phase.kind === 'enroll' ? (
        <div className="space-y-3">
          <p>First time here: scan this with your authenticator app (Google Authenticator, 1Password, Authy).</p>
          {/* eslint-disable-next-line @next/next/no-img-element -- data: URI from Supabase */}
          <img src={phase.qr} alt="QR code for your authenticator app" width={220} height={220} className="bg-white p-2" />
          <p className="text-base">
            Can’t scan? Enter this key by hand: <code className="break-all font-mono">{phase.secret}</code>
          </p>
        </div>
      ) : (
        <p>Enter the 6-digit code from your authenticator app.</p>
      )}
      <label htmlFor="totp" className="block font-semibold">
        6-digit code
      </label>
      <input
        id="totp"
        name="totp"
        inputMode="numeric"
        autoComplete="one-time-code"
        pattern="[0-9]{6}"
        maxLength={6}
        required
        value={code}
        onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
        className="min-h-12 w-48 rounded-lg border border-ink/40 bg-white px-4 font-mono text-2xl tracking-widest"
      />
      {note ? (
        <p role="alert" className="font-semibold text-ember-deep">
          {note}
        </p>
      ) : null}
      <button type="submit" disabled={busy} className="min-h-12 rounded-lg bg-ink px-6 font-semibold text-cream">
        {busy ? 'Checking…' : 'Continue'}
      </button>
    </form>
  );
}
