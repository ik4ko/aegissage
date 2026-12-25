'use server';

import { redirect } from 'next/navigation';
import { requireAdmin } from '@/lib/lp/admin-auth';
import { CURRENT_AUTO_ACK, autoAckSha256 } from '@/lib/lp/auto-ack';

/**
 * Turn the auto-reply on for this exact wording. The form carries the hash
 * of what was shown; if the code changed since the page loaded, nothing is
 * approved. The database stores who, when and the hash, and audits it.
 */
export async function approveAutoAck(formData: FormData): Promise<void> {
  const { supabase } = await requireAdmin();
  if (formData.get('read') !== 'on') redirect('/admin/auto-reply?e=unread');
  const shown = String(formData.get('sha256') ?? '');
  if (shown !== autoAckSha256() || formData.get('id') !== CURRENT_AUTO_ACK.id) redirect('/admin/auto-reply?e=changed');
  const { error } = await supabase.schema('lp').rpc('approve_auto_ack', { p_template_id: CURRENT_AUTO_ACK.id, p_sha256: shown });
  redirect(`/admin/auto-reply?${error ? 'e=failed' : 'ok=on'}`);
}

export async function disableAutoAck(): Promise<void> {
  const { supabase } = await requireAdmin();
  const { error } = await supabase.schema('lp').rpc('disable_auto_ack');
  redirect(`/admin/auto-reply?${error ? 'e=failed' : 'ok=off'}`);
}
