'use client';

import { useActionState, useEffect } from 'react';
import { callLead, type CallState } from './actions';
import { gateText } from '@/lib/lp/admin-labels';

/**
 * One big Call button. The server records the tap (with the consent check)
 * first; only then does the phone's dialer open. Each tap carries a fresh
 * key (a retried request writes one row) and the button is disabled while a
 * tap is being checked.
 */
export function CallButton({ leadId, allowed, reason }: { leadId: string; allowed: boolean; reason: string }) {
  const [state, action, pending] = useActionState<CallState, FormData>(callLead, null);

  useEffect(() => {
    if (state?.ok && state.phone) window.location.href = `tel:${state.phone}`;
  }, [state]);

  if (!allowed) {
    return (
      <div className="space-y-2">
        <button type="button" disabled className="min-h-16 w-full rounded-xl bg-ink/30 px-6 text-2xl font-semibold text-cream">
          Call
        </button>
        <p role="status" className="font-semibold text-ember-deep">
          {gateText(reason)}
        </p>
      </div>
    );
  }

  return (
    <form
      action={(fd: FormData) => {
        fd.set('tap', crypto.randomUUID());
        action(fd);
      }}
      className="space-y-2"
    >
      <input type="hidden" name="lead" value={leadId} />
      <button
        type="submit"
        disabled={pending}
        className="min-h-16 w-full rounded-xl bg-ink px-6 text-2xl font-semibold text-cream disabled:opacity-60"
      >
        {pending ? 'Checking…' : 'Call'}
      </button>
      {state && !state.ok ? (
        <p role="alert" className="font-semibold text-ember-deep">
          {state.reason === 'error' ? 'Could not record the call. Nothing was dialed.' : gateText(state.reason)}
        </p>
      ) : null}
      {state?.ok ? <p role="status">Opening your phone…</p> : null}
    </form>
  );
}
