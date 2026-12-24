import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import { buildTpmoCountsConfig, buildTpmoDisclaimerConfig } from './tpmo-config';

export type TpmoSyncResult =
  | { ok: true; changed: boolean; version: string }
  | { ok: false; reason: string };

/**
 * Pushes the TPMO counts and disclaimer wording from lib/site.ts into
 * lp.app_config (PR-05). Idempotent: the database writes and audits only
 * when something changed, so running it every day costs nothing.
 *
 * Called from the daily cron (/api/internal/sync-leads). Never throws: a
 * failure here must not break the lead drain that shares the cron.
 * Returns codes only, nothing from the database rows.
 */
export async function syncTpmoConfig(supabase: SupabaseClient | null): Promise<TpmoSyncResult> {
  if (!supabase) return { ok: false, reason: 'supabase_not_configured' };
  const source = `commit:${(process.env.VERCEL_GIT_COMMIT_SHA ?? 'local').slice(0, 12)}`;
  try {
    const { data, error } = await supabase.schema('lp').rpc('sync_tpmo_config', {
      p_counts: buildTpmoCountsConfig(),
      p_text: buildTpmoDisclaimerConfig(),
      p_source: source,
    });
    if (error) return { ok: false, reason: `rpc_error:${error.code ?? 'unknown'}` };
    const result = (data ?? {}) as { changed?: boolean; version?: string };
    return { ok: true, changed: Boolean(result.changed), version: String(result.version ?? '') };
  } catch (err) {
    return { ok: false, reason: `rpc_throw:${err instanceof Error ? err.name : 'unknown'}` };
  }
}
