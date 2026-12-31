import 'server-only';

import {
  buildCheckRequest,
  buildTokenRequest,
  parseCredential,
  parseGoogleAdsConfig,
  readIngestResponse,
  readTokenResponse,
  type GoogleAdsConfig,
} from './google-ads-dm';
import { OFFLINE_CONVERSION_NAMES } from './offline-csv';

/**
 * PR-12 wiring for lib/lp/google-ads-dm.ts: environment, Google sign-in and
 * the HTTP calls. Used by lib/lp/measure-run.ts (the 5-minute tick) and the
 * "Check the connection" button on /admin/conversions.
 *
 * Env (all optional; unset = the CSV stays the way):
 *   GOOGLE_ADS_CUSTOMER_ID, GOOGLE_ADS_LOGIN_CUSTOMER_ID (optional),
 *   GOOGLE_ADS_CONVERSION_ACTIONS (JSON, the four action ids),
 *   GOOGLE_DM_SERVICE_ACCOUNT_JSON  or  GOOGLE_DM_OAUTH_CLIENT_ID +
 *   GOOGLE_DM_OAUTH_CLIENT_SECRET + GOOGLE_DM_OAUTH_REFRESH_TOKEN.
 */

export type GoogleAdsReadiness = { ready: true; cfg: GoogleAdsConfig } | { ready: false; missing: string[] };

export function googleAdsReadiness(env: Record<string, string | undefined> = process.env): GoogleAdsReadiness {
  const cfg = parseGoogleAdsConfig(env);
  const missing = 'missing' in cfg ? [...cfg.missing] : [];
  if (!parseCredential(env)) missing.push('GOOGLE_DM_SERVICE_ACCOUNT_JSON (or the three GOOGLE_DM_OAUTH_ values)');
  return missing.length || 'missing' in cfg ? { ready: false, missing } : { ready: true, cfg };
}

export async function googleAccessToken(env: Record<string, string | undefined> = process.env): Promise<{ token: string } | { error: string }> {
  const cred = parseCredential(env);
  if (!cred) return { error: 'no Google credential set' };
  try {
    const req = buildTokenRequest(cred);
    const res = await fetch(req.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: req.body,
      signal: AbortSignal.timeout(8000),
    });
    return readTokenResponse({ status: res.status, text: () => res.text() });
  } catch {
    return { error: 'sign-in failed (network)' };
  }
}

export async function postIngest(url: string, body: string, token: string): Promise<{ status: number; text: () => Promise<string> }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body,
    signal: AbortSignal.timeout(15000),
  });
  return { status: res.status, text: () => res.text() };
}

export type ConnectionCheck = { ok: boolean; lines: { conversion: string; result: string }[]; problem?: string };

/**
 * validateOnly request per conversion action with a fictional click id:
 * checks sign-in, account access and each action id. Google stores nothing.
 */
export async function checkGoogleAdsConnection(): Promise<ConnectionCheck> {
  const r = googleAdsReadiness();
  if (!r.ready) return { ok: false, lines: [], problem: `not set up: ${r.missing.join(', ')}` };
  const tok = await googleAccessToken();
  if ('error' in tok) return { ok: false, lines: [], problem: tok.error };
  const lines: ConnectionCheck['lines'] = [];
  for (const conversion of Object.keys(OFFLINE_CONVERSION_NAMES)) {
    const req = buildCheckRequest(conversion, r.cfg);
    if (!req) continue;
    let result: string;
    try {
      const out = await readIngestResponse(await postIngest(req.url, req.body, tok.token));
      // A refusal of the fictional click id itself still proves sign-in,
      // account access and the action id are fine.
      result = out.outcome === 'delivered' || (out.outcome === 'invalid' && /gclid/i.test(out.error)) ? 'ok' : out.error;
    } catch {
      result = 'network error';
    }
    lines.push({ conversion, result });
  }
  return { ok: lines.length > 0 && lines.every((l) => l.result === 'ok'), lines };
}
