'use server';

import { redirect } from 'next/navigation';
import { requireAdmin } from '@/lib/lp/admin-auth';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * After uploading the CSV in Google Ads: mark exactly the rows that were in
 * the file as sent. The ids come from the same page render as the download
 * link, and the database only changes rows still waiting (audited).
 */
export async function markOfflineUploaded(formData: FormData): Promise<void> {
  const { supabase } = await requireAdmin();
  if (formData.get('uploaded') !== 'on') redirect('/admin/conversions?e=unticked');
  const ids = String(formData.get('ids') ?? '').split(',').filter((x) => UUID.test(x));
  if (ids.length === 0 || ids.length > 500) redirect('/admin/conversions?e=failed');
  const { data, error } = await supabase.schema('lp').rpc('agent_offline_mark_uploaded', { p_ids: ids });
  redirect(`/admin/conversions?${error ? 'e=failed' : `ok=marked&n=${Number(data ?? 0)}`}`);
}

/** Failed GA4 sends → waiting again, same stored payload (audited). */
export async function replayGa4(): Promise<void> {
  const { supabase } = await requireAdmin();
  const { data, error } = await supabase.schema('lp').rpc('agent_outbox_replay', { p_destination: 'ga4' });
  redirect(`/admin/conversions?${error ? 'e=failed' : `ok=replayed&n=${Number(data ?? 0)}`}`);
}
