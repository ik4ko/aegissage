import 'server-only';

import { buildCheckRequest, parseMetaConfig, readCheckResponse, type MetaConfig } from './meta-capi';

/**
 * PR-13 wiring for lib/lp/meta-capi.ts: environment and the HTTP calls.
 * Used by lib/lp/measure-run.ts (the 5-minute tick) and the "Check the
 * connection" button on /admin/conversions.
 *
 * Env (all optional; unset = nothing goes to Meta):
 *   META_DATASET_ID, META_CAPI_TOKEN, META_GRAPH_VERSION (optional),
 *   META_TEST_EVENT_CODE (optional: while set, every event goes to Events
 *   Manager → Test events only, never counted).
 */

export type MetaReadiness = { ready: true; cfg: MetaConfig } | { ready: false; missing: string[] };

export function metaReadiness(env: Record<string, string | undefined> = process.env): MetaReadiness {
  const cfg = parseMetaConfig(env);
  return 'missing' in cfg ? { ready: false, missing: cfg.missing } : { ready: true, cfg };
}

export function metaTestEventCode(env: Record<string, string | undefined> = process.env): string | null {
  const v = env.META_TEST_EVENT_CODE?.trim();
  return v && /^[A-Za-z0-9]{4,40}$/.test(v) ? v : null;
}

export async function postMetaEvents(url: string, body: string): Promise<{ status: number; text: () => Promise<string> }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
    signal: AbortSignal.timeout(15000),
  });
  return { status: res.status, text: () => res.text() };
}

/** Read-only: asks Meta for the dataset's id with the token. Sends no event. */
export async function checkMetaConnection(): Promise<{ ok: boolean; result: string }> {
  const r = metaReadiness();
  if (!r.ready) return { ok: false, result: `not set up: ${r.missing.join(', ')}` };
  const req = buildCheckRequest(r.cfg);
  try {
    const res = await fetch(req.url, { headers: { Authorization: req.authorization }, signal: AbortSignal.timeout(8000) });
    const result = await readCheckResponse({ status: res.status, text: () => res.text() }, r.cfg);
    return { ok: result === 'ok', result };
  } catch {
    return { ok: false, result: 'network error' };
  }
}
