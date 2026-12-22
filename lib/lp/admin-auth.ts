import 'server-only';

import { createServerClient } from '@supabase/ssr';
import type { SupabaseClient, User } from '@supabase/supabase-js';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';

/**
 * Agent-only pages under /admin (lead pipeline, spec §5 and §12).
 *
 * Access = a Supabase auth user who is listed in lp.admins AND has finished
 * the TOTP step (assurance level aal2). The database enforces the same rule
 * in lp.is_admin(), so this file is the polite front door, not the lock: a
 * session that skipped these checks would still read nothing.
 *
 * Uses the public anon key plus the visitor's own session cookie. The
 * service-role key is never used here, so every query runs under RLS.
 * Consumer pages never import this module; there is no account on the
 * public site.
 */
export async function getAdminSupabase(): Promise<SupabaseClient | null> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) return null;
  const store = await cookies();
  return createServerClient(url, key, {
    cookies: {
      getAll: () => store.getAll(),
      setAll: (list) => {
        try {
          for (const { name, value, options } of list) store.set(name, value, options);
        } catch {
          // Called from a Server Component render, where cookies are read-only.
          // The session refresh is written on the next action or route call.
        }
      },
    },
  });
}

export type AdminGate =
  | { state: 'unconfigured' }
  | { state: 'no-session' }
  | { state: 'needs-totp'; user: User }
  | { state: 'not-admin'; user: User }
  | { state: 'ok'; user: User; supabase: SupabaseClient; label: string };

export async function checkAdmin(): Promise<AdminGate> {
  const supabase = await getAdminSupabase();
  if (!supabase) return { state: 'unconfigured' };

  const { data: userData } = await supabase.auth.getUser();
  const user = userData.user;
  if (!user) return { state: 'no-session' };

  const { data: aal } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
  if (aal?.currentLevel !== 'aal2') return { state: 'needs-totp', user };

  // RLS on lp.admins returns the row only when lp.is_admin() is true.
  const { data: row } = await supabase
    .schema('lp')
    .from('admins')
    .select('label')
    .eq('user_id', user.id)
    .maybeSingle();
  if (!row) return { state: 'not-admin', user };

  return { state: 'ok', user, supabase, label: String(row.label) };
}

/** For pages and actions: returns the admin context or redirects. */
export async function requireAdmin(): Promise<Extract<AdminGate, { state: 'ok' }>> {
  const gate = await checkAdmin();
  if (gate.state === 'ok') return gate;
  if (gate.state === 'needs-totp') redirect('/admin/verify');
  if (gate.state === 'not-admin') redirect('/admin/login?e=not-admin');
  redirect('/admin/login');
}
