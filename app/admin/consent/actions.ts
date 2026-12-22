'use server';

import { redirect } from 'next/navigation';
import { requireAdmin } from '@/lib/lp/admin-auth';

/**
 * G2 approve. The database function checks admin + TOTP again, refuses if
 * the text changed since the page was shown (hash), writes the audit row and
 * freezes the version.
 */
export async function approveConsentText(formData: FormData): Promise<void> {
  const { supabase } = await requireAdmin();
  const id = String(formData.get('id') ?? '');
  const sha = String(formData.get('sha256') ?? '');
  if (formData.get('read') !== 'on') redirect('/admin/consent?e=unread');
  if (!/^[a-z0-9-]{1,80}$/.test(id) || !/^[0-9a-f]{64}$/.test(sha)) redirect('/admin/consent?e=failed');

  const { error } = await supabase.schema('lp').rpc('approve_consent_text', { p_id: id, p_sha256: sha });
  if (error) {
    const m = error.message;
    redirect(`/admin/consent?e=${/changed since/.test(m) ? 'changed' : /already approved/.test(m) ? 'approved' : 'failed'}`);
  }
  redirect(`/admin/consent?ok=${encodeURIComponent(id)}`);
}
