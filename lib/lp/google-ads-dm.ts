/**
 * Lead pipeline PR-12: Google Ads offline conversions through Google's
 * Data Manager API (events:ingest). Replaces the hand CSV upload (PR-08)
 * once the agent turns "automatic upload" on at /admin/conversions.
 *
 * Why the Data Manager API: since June 15 2026 Google requires every new
 * offline conversion integration to use it; the Google Ads API upload is
 * kept only for existing allow-listed integrations.
 *
 * Policy (A-7, checked Dec 30 2026): GCLID ONLY. Google's customer data
 * policies treat health or medical information as a sensitive category that
 * cannot be used for enhanced conversions, so no email, phone or hashed
 * identifier ever leaves, no Customer Match, and no consent claim is sent.
 * Each event is: click id, conversion action, time, value 0, USD, and the
 * outbox row id as the transaction id (Google keeps one conversion per id,
 * so a retry never counts twice).
 *
 * Pure module (only node:crypto for signing): builds requests and reads
 * answers. lib/lp/google-ads-run.ts does the fetches; lib/lp/measure.ts
 * runs the loop. Tested offline by scripts/test-lp-google-ads.mjs.
 */
import { createSign } from 'node:crypto';
import { OFFLINE_CONVERSION_NAMES } from './offline-csv';

export const DM_INGEST_URL = 'https://datamanager.googleapis.com/v1/events:ingest';
export const DM_SCOPE = 'https://www.googleapis.com/auth/datamanager';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
/** Google's limit is 2000 per request; claims are at most 100. */
export const DM_MAX_EVENTS = 100;
/** A fixed fictional click id for the connection check (validateOnly: nothing is stored). */
export const CHECK_GCLID = 'AegisSage-connection-check-0000';

export type OfflinePayload = {
  conversion: string;
  gclid: string;
  occurred_at: string;
  value: number | string | null;
  currency: string;
  is_test: boolean;
};
export type OfflineClaim = { id: string; attempt: number; payload: OfflinePayload };

export type GoogleAdsConfig = {
  /** Google Ads account that owns the conversion actions (10 digits). */
  customerId: string;
  /** Manager account the credential signs in through, if any (10 digits). */
  loginCustomerId: string | null;
  /** Conversion action id for each of our four events. */
  actions: Record<string, string>;
};

export type DmOutcome =
  | { outcome: 'delivered'; ref: string | null }
  | { outcome: 'retry'; error: string; ref?: string | null }
  | { outcome: 'invalid'; error: string; ref?: string | null };

const PAYLOAD_KEYS = ['conversion', 'currency', 'gclid', 'is_test', 'occurred_at', 'value'];
const GCLID = /^[A-Za-z0-9_-]{10,200}$/;
const ACCOUNT = /^[0-9]{10}$/;
const ACTION_ID = /^[0-9]{1,20}$/;
const ROW_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const digits = (v: string | undefined) => (v ?? '').replace(/[\s-]/g, '');

/**
 * Reads the account setup from the environment. Returns what is missing
 * instead of guessing (CLAUDE.md: never invent account ids).
 *   GOOGLE_ADS_CUSTOMER_ID          123-456-7890
 *   GOOGLE_ADS_LOGIN_CUSTOMER_ID    optional manager account
 *   GOOGLE_ADS_CONVERSION_ACTIONS   {"lead_submitted":"…","lead_qualified":"…",
 *                                    "qualified_call":"…","application_submitted":"…"}
 */
export function parseGoogleAdsConfig(env: Record<string, string | undefined>): GoogleAdsConfig | { missing: string[] } {
  const missing: string[] = [];
  const customerId = digits(env.GOOGLE_ADS_CUSTOMER_ID);
  if (!ACCOUNT.test(customerId)) missing.push('GOOGLE_ADS_CUSTOMER_ID');
  const login = digits(env.GOOGLE_ADS_LOGIN_CUSTOMER_ID);
  if (login && !ACCOUNT.test(login)) missing.push('GOOGLE_ADS_LOGIN_CUSTOMER_ID');
  let actions: Record<string, string> = {};
  try {
    const parsed = JSON.parse(env.GOOGLE_ADS_CONVERSION_ACTIONS || '{}') as Record<string, unknown>;
    for (const k of Object.keys(OFFLINE_CONVERSION_NAMES)) {
      const v = String(parsed[k] ?? '').trim();
      if (ACTION_ID.test(v)) actions[k] = v;
    }
    if (Object.keys(parsed).some((k) => !(k in OFFLINE_CONVERSION_NAMES))) actions = {};
  } catch {
    actions = {};
  }
  if (Object.keys(actions).length !== Object.keys(OFFLINE_CONVERSION_NAMES).length) missing.push('GOOGLE_ADS_CONVERSION_ACTIONS');
  return missing.length ? { missing } : { customerId, loginCustomerId: login || null, actions };
}

/** Why a row must never be sent, or null when it is fine. Never "fixes" a row. */
export function refuseRow(row: OfflineClaim, cfg: GoogleAdsConfig): string | null {
  const p = row.payload as Record<string, unknown>;
  if (!ROW_ID.test(row.id)) return 'bad row id';
  if (!p || typeof p !== 'object') return 'no payload';
  const keys = Object.keys(p).sort();
  if (keys.join(',') !== PAYLOAD_KEYS.join(',')) return 'payload keys not allow-listed';
  if (p.is_test !== false) return 'test row: never uploaded';
  if (typeof p.conversion !== 'string' || !cfg.actions[p.conversion]) return 'conversion not mapped';
  if (typeof p.gclid !== 'string' || !GCLID.test(p.gclid)) return 'bad gclid';
  if (typeof p.occurred_at !== 'string' || !Number.isFinite(Date.parse(p.occurred_at))) return 'bad time';
  if (Number(p.value ?? 0) !== 0) return 'value must be 0';
  if (p.currency !== 'USD') return 'currency must be USD';
  return null;
}

type DmEvent = {
  adIdentifiers: { gclid: string };
  conversionValue: number;
  currency: 'USD';
  eventTimestamp: string;
  transactionId: string;
  eventSource: 'WEB';
};

function destination(cfg: GoogleAdsConfig, actionId: string) {
  return {
    operatingAccount: { accountType: 'GOOGLE_ADS', accountId: cfg.customerId },
    ...(cfg.loginCustomerId ? { loginAccount: { accountType: 'GOOGLE_ADS', accountId: cfg.loginCustomerId } } : {}),
    productDestinationId: actionId,
  };
}

function event(gclid: string, at: string, transactionId: string): DmEvent {
  return {
    adIdentifiers: { gclid },
    conversionValue: 0,
    currency: 'USD',
    eventTimestamp: new Date(at).toISOString(),
    transactionId,
    eventSource: 'WEB',
  };
}

/**
 * One request for rows of ONE conversion (one destination). Rows of another
 * conversion are a caller bug and refused. Returns the body plus which rows
 * went in and which were refused (with the reason).
 */
export function buildIngestRequest(
  rows: OfflineClaim[],
  conversion: string,
  cfg: GoogleAdsConfig,
  opts: { validateOnly?: boolean } = {},
): { url: string; body: string; included: string[]; refused: { id: string; reason: string }[] } | null {
  const actionId = cfg.actions[conversion];
  const included: string[] = [];
  const refused: { id: string; reason: string }[] = [];
  const events: DmEvent[] = [];
  for (const r of rows.slice(0, DM_MAX_EVENTS)) {
    const why = refuseRow(r, cfg) ?? (r.payload.conversion !== conversion ? 'wrong conversion for this request' : null);
    if (why) {
      refused.push({ id: r.id, reason: why });
      continue;
    }
    events.push(event(r.payload.gclid, r.payload.occurred_at, r.id));
    included.push(r.id);
  }
  for (const r of rows.slice(DM_MAX_EVENTS)) refused.push({ id: r.id, reason: 'over the batch size' });
  if (!actionId || events.length === 0) return { url: DM_INGEST_URL, body: '', included: [], refused };
  const body = JSON.stringify({
    destinations: [destination(cfg, actionId)],
    events,
    ...(opts.validateOnly ? { validateOnly: true } : {}),
  });
  return { url: DM_INGEST_URL, body, included, refused };
}

/** validateOnly request with a fictional click id: checks sign-in, account and action; stores nothing. */
export function buildCheckRequest(conversion: string, cfg: GoogleAdsConfig, now = new Date()): { url: string; body: string } | null {
  const actionId = cfg.actions[conversion];
  if (!actionId) return null;
  return {
    url: DM_INGEST_URL,
    body: JSON.stringify({
      destinations: [destination(cfg, actionId)],
      events: [event(CHECK_GCLID, now.toISOString(), `check-${conversion}-${now.getTime()}`)],
      validateOnly: true,
    }),
  };
}

type GoogleError = { error?: { code?: number; status?: string; message?: string; details?: { fieldViolations?: { field?: string }[] }[] } };

/** Short, plain error text: status + first field path. Never echoes the payload or a click id. */
function errorText(status: number, text: string): string {
  let g: GoogleError = {};
  try {
    g = JSON.parse(text || '{}') as GoogleError;
  } catch {
    /* not JSON */
  }
  const field = g.error?.details?.flatMap((d) => d.fieldViolations ?? [])[0]?.field ?? '';
  return `Google ${status} ${g.error?.status ?? ''} ${field}`.replace(/[^A-Za-z0-9 ._:/()-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 120);
}

/**
 * 2xx → delivered (accepted for processing; requestId kept as the ref).
 * 401/403 (sign-in or account access), 408, 429, 5xx → retry: fixable by
 * setup or time. Other 4xx → invalid (dead at once; the row is wrong).
 */
export async function readIngestResponse(res: { status: number; text: () => Promise<string> }): Promise<DmOutcome> {
  const text = await res.text().catch(() => '');
  if (res.status >= 200 && res.status < 300) {
    let ref: string | null = null;
    try {
      const id = (JSON.parse(text || '{}') as { requestId?: unknown }).requestId;
      if (typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,120}$/.test(id)) ref = id;
    } catch {
      /* body not JSON: still accepted */
    }
    return { outcome: 'delivered', ref };
  }
  const error = errorText(res.status, text);
  if (res.status === 401 || res.status === 403 || res.status === 408 || res.status === 429 || res.status >= 500) {
    return { outcome: 'retry', error };
  }
  return { outcome: 'invalid', error };
}

// ── Sign-in ──────────────────────────────────────────────────────────────
export type ServiceAccount = { client_email: string; private_key: string; token_uri?: string };
export type OAuthClient = { clientId: string; clientSecret: string; refreshToken: string };
export type DmCredential = { kind: 'service_account'; sa: ServiceAccount } | { kind: 'oauth'; oauth: OAuthClient };

/**
 * One of:
 *   GOOGLE_DM_SERVICE_ACCOUNT_JSON   the key file's JSON (raw or base64)
 *   GOOGLE_DM_OAUTH_CLIENT_ID + GOOGLE_DM_OAUTH_CLIENT_SECRET + GOOGLE_DM_OAUTH_REFRESH_TOKEN
 */
export function parseCredential(env: Record<string, string | undefined>): DmCredential | null {
  const raw = env.GOOGLE_DM_SERVICE_ACCOUNT_JSON?.trim();
  if (raw) {
    for (const text of [raw, Buffer.from(raw, 'base64').toString('utf8')]) {
      try {
        const j = JSON.parse(text) as Partial<ServiceAccount>;
        if (typeof j.client_email === 'string' && /@.+\.iam\.gserviceaccount\.com$/.test(j.client_email)
            && typeof j.private_key === 'string' && j.private_key.includes('PRIVATE KEY')) {
          return { kind: 'service_account', sa: { client_email: j.client_email, private_key: j.private_key } };
        }
      } catch {
        /* try the next reading */
      }
    }
    return null;
  }
  const clientId = env.GOOGLE_DM_OAUTH_CLIENT_ID?.trim();
  const clientSecret = env.GOOGLE_DM_OAUTH_CLIENT_SECRET?.trim();
  const refreshToken = env.GOOGLE_DM_OAUTH_REFRESH_TOKEN?.trim();
  if (clientId && clientSecret && refreshToken) return { kind: 'oauth', oauth: { clientId, clientSecret, refreshToken } };
  return null;
}

const b64url = (s: string | Buffer) => Buffer.from(s).toString('base64url');

/** Signed JWT for the service-account "jwt-bearer" grant (RS256, 1 hour). */
export function serviceAccountAssertion(sa: ServiceAccount, nowSec = Math.floor(Date.now() / 1000)): string {
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64url(JSON.stringify({ iss: sa.client_email, scope: DM_SCOPE, aud: GOOGLE_TOKEN_URL, iat: nowSec, exp: nowSec + 3600 }));
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${claims}`);
  return `${header}.${claims}.${signer.sign(sa.private_key).toString('base64url')}`;
}

/** Form body for Google's token endpoint. */
export function buildTokenRequest(cred: DmCredential, nowSec?: number): { url: string; body: string } {
  const form =
    cred.kind === 'service_account'
      ? new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: serviceAccountAssertion(cred.sa, nowSec) })
      : new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: cred.oauth.clientId,
          client_secret: cred.oauth.clientSecret,
          refresh_token: cred.oauth.refreshToken,
        });
  return { url: GOOGLE_TOKEN_URL, body: form.toString() };
}

export async function readTokenResponse(res: { status: number; text: () => Promise<string> }): Promise<{ token: string } | { error: string }> {
  const text = await res.text().catch(() => '');
  let j: { access_token?: unknown; error?: unknown } = {};
  try {
    j = JSON.parse(text || '{}');
  } catch {
    /* not JSON */
  }
  if (res.status === 200 && typeof j.access_token === 'string' && j.access_token.length > 10) return { token: j.access_token };
  const code = typeof j.error === 'string' ? j.error.replace(/[^a-z_]/g, '').slice(0, 40) : '';
  return { error: `sign-in failed (HTTP ${res.status}${code ? ` ${code}` : ''})` };
}
