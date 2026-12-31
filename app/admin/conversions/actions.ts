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

const POLICY = /^google-ads-gclid-only-[0-9]{4}-[0-9]{2}-[0-9]{2}$/;

/**
 * PR-12: turn the automatic Google Ads upload on (needs the policy note
 * ticked and its exact version) or back to the file. The database checks
 * agent + TOTP, the version, and audits the change.
 */
export async function setOfflineMode(formData: FormData): Promise<void> {
  const { supabase } = await requireAdmin();
  const mode = String(formData.get('mode') ?? '');
  if (mode !== 'api' && mode !== 'csv') redirect('/admin/conversions?e=failed');
  let version: string | null = null;
  if (mode === 'api') {
    if (formData.get('policy') !== 'on') redirect('/admin/conversions?e=policy');
    version = String(formData.get('policy_version') ?? '');
    if (!POLICY.test(version)) redirect('/admin/conversions?e=failed');
    const { googleAdsReadiness } = await import('@/lib/lp/google-ads-run');
    if (!googleAdsReadiness().ready) redirect('/admin/conversions?e=notready');
  }
  const { error } = await supabase.schema('lp').rpc('agent_set_offline_mode', { p_mode: mode, p_policy_version: version });
  redirect(`/admin/conversions?${error ? 'e=failed' : `ok=mode-${mode}`}`);
}

/** PR-12: validateOnly request per conversion action (fictional click id; Google stores nothing). */
export async function checkGoogleAds(): Promise<void> {
  await requireAdmin();
  const { checkGoogleAdsConnection } = await import('@/lib/lp/google-ads-run');
  const r = await checkGoogleAdsConnection();
  const why = r.problem ?? r.lines.filter((l) => l.result !== 'ok').map((l) => `${l.conversion}: ${l.result}`).join('; ');
  const qs = new URLSearchParams(r.ok ? { check: 'ok' } : { check: 'fail', why: why.slice(0, 300) });
  redirect(`/admin/conversions?${qs}`);
}

/** PR-12: failed Google Ads rows → waiting again (api mode only; same transaction id, so never counted twice). */
export async function replayGoogle(): Promise<void> {
  const { supabase } = await requireAdmin();
  const { data, error } = await supabase.schema('lp').rpc('agent_outbox_replay', { p_destination: 'google_offline' });
  redirect(`/admin/conversions?${error ? 'e=failed' : `ok=replayed-google&n=${Number(data ?? 0)}`}`);
}
