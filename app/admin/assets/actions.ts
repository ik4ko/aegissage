'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { requireAdmin } from '@/lib/lp/admin-auth';
import { assetErrorCode, parseAssetForm, PLATFORMS } from '@/lib/lp/creative-forms';
import type { LintResult } from '@/lib/lint';

const ASSET_ID = /^[A-Za-z0-9-]{1,80}$/;
const SHA = /^[0-9a-f]{64}$/;

export type CheckState = { ok: true; lint: LintResult } | { ok: false; code: string } | null;

/** "Check only": runs the linter on the server, saves nothing. */
export async function checkAsset(_prev: CheckState, formData: FormData): Promise<CheckState> {
  await requireAdmin();
  const parsed = parseAssetForm(formData);
  return parsed.ok ? { ok: true, lint: parsed.lint } : { ok: false, code: parsed.code };
}

/** Save as a new version (linter result stored with it). */
export async function saveAsset(_prev: CheckState, formData: FormData): Promise<CheckState> {
  const { supabase } = await requireAdmin();
  const parsed = parseAssetForm(formData);
  if (!parsed.ok) return { ok: false, code: parsed.code };
  const { data, error } = await supabase.schema('lp').rpc('agent_save_asset', { p: parsed.payload });
  if (error) return { ok: false, code: assetErrorCode(error.message) };
  const r = data as { asset_id: string; version: number };
  revalidatePath('/admin/assets');
  redirect(`/admin/assets/${r.asset_id}?ok=saved-v${r.version}`);
}

/** G1 (and G4 when a carrier is named). */
export async function approveAsset(formData: FormData): Promise<void> {
  const { supabase } = await requireAdmin();
  const asset = String(formData.get('asset') ?? '');
  const version = Number(formData.get('version'));
  const sha = String(formData.get('sha256') ?? '');
  if (!ASSET_ID.test(asset)) redirect('/admin/assets');
  if (!Number.isInteger(version) || version < 1 || !SHA.test(sha)) redirect(`/admin/assets/${asset}?e=bad_key`);
  if (formData.get('read') !== 'on') redirect(`/admin/assets/${asset}?e=unread`);
  const { error } = await supabase.schema('lp').rpc('agent_approve_asset', { p_asset_id: asset, p_version: version, p_sha256: sha });
  revalidatePath(`/admin/assets/${asset}`);
  redirect(`/admin/assets/${asset}?${error ? `e=${assetErrorCode(error.message)}` : `ok=approved-v${version}`}`);
}

/** Live / paused / killed / retired. Publishing on the platform stays manual. */
export async function setAssetStatus(formData: FormData): Promise<void> {
  const { supabase } = await requireAdmin();
  const asset = String(formData.get('asset') ?? '');
  const version = Number(formData.get('version'));
  const to = String(formData.get('to') ?? '');
  if (!ASSET_ID.test(asset)) redirect('/admin/assets');
  if (!Number.isInteger(version) || version < 1) redirect(`/admin/assets/${asset}?e=bad_key`);
  const platforms = formData.getAll('platform').map(String);
  if (!platforms.every((p) => (PLATFORMS as readonly string[]).includes(p))) redirect(`/admin/assets/${asset}?e=bad_platform`);
  if ((to === 'killed' || to === 'retired') && formData.get('confirm') !== 'on') redirect(`/admin/assets/${asset}?e=confirm`);
  const { error } = await supabase.schema('lp').rpc('agent_set_asset_status', {
    p_asset_id: asset, p_version: version, p_to: to, p_platforms: to === 'live' && platforms.length ? platforms : null,
  });
  revalidatePath(`/admin/assets/${asset}`);
  redirect(`/admin/assets/${asset}?${error ? `e=${assetErrorCode(error.message)}` : `ok=${to}-v${version}`}`);
}
