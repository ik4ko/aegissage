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

const META_CATEGORY = new Set(['none_shown', 'financial_products_services', 'health_wellness', 'other']);
const META_RESTRICTION = new Set(['none', 'limited', 'blocked']);
const META_NOTE = /^meta-capi-fbc-only-[0-9]{4}-[0-9]{2}-[0-9]{2}$/;

/**
 * PR-13: record what Events Manager shows for the aegissage.com dataset
 * (fixed choices only). A check that blocks the event turns sending off.
 */
export async function recordMetaCheck(formData: FormData): Promise<void> {
  const { supabase } = await requireAdmin();
  const category = String(formData.get('category') ?? '');
  const restriction = String(formData.get('restriction') ?? '');
  const accepted = String(formData.get('accepted') ?? '');
  if (!META_CATEGORY.has(category) || !META_RESTRICTION.has(restriction) || (accepted !== 'yes' && accepted !== 'no')) {
    redirect('/admin/conversions?e=metacheck');
  }
  const { data, error } = await supabase.schema('lp').rpc('agent_meta_record_check', {
    p_category: category,
    p_restriction: restriction,
    p_qualified_call_accepted: accepted === 'yes',
  });
  const off = (data as { turned_off?: boolean } | null)?.turned_off;
  redirect(`/admin/conversions?${error ? 'e=failed' : off ? 'ok=meta-check-off' : 'ok=meta-check'}`);
}

/** PR-13: turn Meta sending on (needs a usable check + the note ticked) or off. Audited in the database. */
export async function setMetaCapi(formData: FormData): Promise<void> {
  const { supabase } = await requireAdmin();
  const on = formData.get('on') === 'true';
  let note: string | null = null;
  if (on) {
    if (formData.get('policy') !== 'on') redirect('/admin/conversions?e=policy');
    note = String(formData.get('check_version') ?? '');
    if (!META_NOTE.test(note)) redirect('/admin/conversions?e=failed');
    const { metaReadiness } = await import('@/lib/lp/meta-capi-run');
    if (!metaReadiness().ready) redirect('/admin/conversions?e=metanotready');
  }
  const { error } = await supabase.schema('lp').rpc('agent_set_meta_capi', { p_on: on, p_check_version: note });
  redirect(`/admin/conversions?${error ? 'e=metaon' : `ok=meta-${on ? 'on' : 'off'}`}`);
}

/** PR-13: read-only check (asks Meta for the dataset id; sends no event). */
export async function checkMeta(): Promise<void> {
  await requireAdmin();
  const { checkMetaConnection } = await import('@/lib/lp/meta-capi-run');
  const r = await checkMetaConnection();
  const qs = new URLSearchParams(r.ok ? { mcheck: 'ok' } : { mcheck: 'fail', why: r.result.slice(0, 300) });
  redirect(`/admin/conversions?${qs}`);
}

/** PR-13: failed Meta rows → waiting again (only while sending is on; same event id, so never counted twice). */
export async function replayMeta(): Promise<void> {
  const { supabase } = await requireAdmin();
  const { data, error } = await supabase.schema('lp').rpc('agent_outbox_replay', { p_destination: 'meta_capi' });
  redirect(`/admin/conversions?${error ? 'e=failed' : `ok=replayed-meta&n=${Number(data ?? 0)}`}`);
}
