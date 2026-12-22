'use server';

import { redirect } from 'next/navigation';
import { getAdminSupabase } from '@/lib/lp/admin-auth';

export async function leaveAdmin(): Promise<void> {
  const supabase = await getAdminSupabase();
  await supabase?.auth.signOut();
  redirect('/admin/login');
}
