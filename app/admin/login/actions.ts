'use server';

import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { getAdminSupabase } from '@/lib/lp/admin-auth';

export async function sendAdminLink(formData: FormData): Promise<void> {
  const email = String(formData.get('email') ?? '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) redirect('/admin/login?e=invalid');

  const supabase = await getAdminSupabase();
  if (!supabase) redirect('/admin/login');

  const h = await headers();
  const host = h.get('x-forwarded-host') ?? h.get('host');
  const proto = h.get('x-forwarded-proto') ?? 'https';

  // shouldCreateUser: false — a link goes only to an existing auth user. The
  // reply is the same either way, so the form never reveals who has access.
  await supabase.auth.signInWithOtp({
    email,
    options: { shouldCreateUser: false, emailRedirectTo: `${proto}://${host}/admin/auth/callback` },
  });
  redirect('/admin/login?sent=1');
}
