/**
 * Lead pipeline PR-13: Meta Conversions API (server events), behind the
 * dataset category check the agent records on /admin/conversions
 * (spec §4 "Platform rules", assumption A-6).
 *
 * What leaves, per event (nothing else, ever):
 *   event_name     "qualified_call" (honest custom event name; renaming lead
 *                  events so Meta cannot tell what they are is REFUSED, C-09)
 *   event_time     seconds; Meta refuses events older than 7 days
 *   event_id       our outbox row id (Meta de-duplicates on event_id +
 *                  event_name, so a retry never counts twice)
 *   action_source  "phone_call" (a qualified call happens on the phone)
 *   user_data.fbc  fb.1.<when the click was seen, ms>.<fbclid>
 * No email, phone, name, ZIP, IP, user agent, external id, nothing hashed,
 * no custom_data, no event_source_url.
 *
 * Pure module: builds requests and reads answers. lib/lp/meta-capi-run.ts
 * does the fetches; lib/lp/measure.ts runs the loop. Tested offline by
 * scripts/test-lp-meta-capi.mjs.
 */

/** Graph API v26.0 was released July 29 2026. Override with META_GRAPH_VERSION. */
export const META_DEFAULT_GRAPH_VERSION = 'v26.0';
export const META_GRAPH_HOST = 'https://graph.facebook.com';
/** Meta allows up to 1000 per request; claims are at most 100. */
export const META_MAX_EVENTS = 100;
/** Meta: "up to 7 days before" the send; one older event fails the whole batch. Keep an hour of margin. */
export const META_MAX_AGE_MS = (7 * 24 - 1) * 3600 * 1000;
/** The only events that may ever go to Meta (spec §4 event table). */
export const META_EVENT_NAMES = ['qualified_call'] as const;

export type MetaPayload = {
  event_name: string;
  fbclid: string;
  fbclid_seen_ms: number;
  occurred_at: string;
  is_test: boolean;
};
export type MetaClaim = { id: string; attempt: number; payload: MetaPayload };

export type MetaConfig = { datasetId: string; token: string; version: string };

export type MetaOutcome =
  | { outcome: 'delivered'; ref: string | null }
  | { outcome: 'retry'; error: string; ref?: string | null }
  | { outcome: 'invalid'; error: string; ref?: string | null };

const PAYLOAD_KEYS = ['event_name', 'fbclid', 'fbclid_seen_ms', 'is_test', 'occurred_at'];
const FBCLID = /^[A-Za-z0-9_-]{10,500}$/;
const DATASET = /^[0-9]{5,20}$/;
const VERSION = /^v[0-9]{2}\.0$/;
const ROW_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Reads the setup from the environment. Returns what is missing instead of
 * guessing (CLAUDE.md: never invent account ids).
 *   META_DATASET_ID     the aegissage.com dataset (pixel) id, digits
 *   META_CAPI_TOKEN     system user access token for that dataset
 *   META_GRAPH_VERSION  optional, e.g. v26.0
 */
export function parseMetaConfig(env: Record<string, string | undefined>): MetaConfig | { missing: string[] } {
  const missing: string[] = [];
  const datasetId = (env.META_DATASET_ID ?? '').trim();
  if (!DATASET.test(datasetId)) missing.push('META_DATASET_ID');
  const token = (env.META_CAPI_TOKEN ?? '').trim();
  if (token.length < 20 || /\s/.test(token)) missing.push('META_CAPI_TOKEN');
  const version = (env.META_GRAPH_VERSION ?? '').trim() || META_DEFAULT_GRAPH_VERSION;
  if (!VERSION.test(version)) missing.push('META_GRAPH_VERSION');
  return missing.length ? { missing } : { datasetId, token, version };
}

/** fb.<subdomain index>.<creation time ms>.<fbclid>; index 1 = aegissage.com. */
export function fbcValue(fbclid: string, seenMs: number): string {
  return `fb.1.${Math.floor(seenMs)}.${fbclid}`;
}

/** Why a row must never be sent, or null when it is fine. Never "fixes" a row. */
export function refuseRow(row: MetaClaim, now = Date.now()): string | null {
  const p = row.payload as Record<string, unknown>;
  if (!ROW_ID.test(row.id)) return 'bad row id';
  if (!p || typeof p !== 'object') return 'no payload';
  if (Object.keys(p).sort().join(',') !== PAYLOAD_KEYS.join(',')) return 'payload keys not allow-listed';
  if (p.is_test !== false) return 'test row: never sent';
  if (typeof p.event_name !== 'string' || !(META_EVENT_NAMES as readonly string[]).includes(p.event_name)) return 'event not allowed';
  if (typeof p.fbclid !== 'string' || !FBCLID.test(p.fbclid)) return 'bad fbclid';
  const seen = Number(p.fbclid_seen_ms);
  if (!Number.isFinite(seen) || seen < 1_500_000_000_000 || seen > now + 3600_000) return 'bad click time';
  const at = typeof p.occurred_at === 'string' ? Date.parse(p.occurred_at) : NaN;
  if (!Number.isFinite(at) || at > now + 3600_000) return 'bad time';
  if (now - at > META_MAX_AGE_MS) return 'older than 7 days: Meta no longer accepts it';
  return null;
}

type MetaEvent = {
  event_name: string;
  event_time: number;
  event_id: string;
  action_source: 'phone_call';
  user_data: { fbc: string };
};

export function eventsUrl(cfg: MetaConfig): string {
  return `${META_GRAPH_HOST}/${cfg.version}/${cfg.datasetId}/events`;
}

/**
 * One request for up to 100 rows. The token goes in the body, never the URL
 * (URLs end up in logs). Returns the body plus which rows went in and which
 * were refused (with the reason).
 */
export function buildEventsRequest(
  rows: MetaClaim[],
  cfg: MetaConfig,
  opts: { testEventCode?: string | null; now?: number } = {},
): { url: string; body: string; included: string[]; refused: { id: string; reason: string }[] } {
  const now = opts.now ?? Date.now();
  const included: string[] = [];
  const refused: { id: string; reason: string }[] = [];
  const data: MetaEvent[] = [];
  for (const r of rows.slice(0, META_MAX_EVENTS)) {
    const why = refuseRow(r, now);
    if (why) {
      refused.push({ id: r.id, reason: why });
      continue;
    }
    data.push({
      event_name: r.payload.event_name,
      event_time: Math.floor(Date.parse(r.payload.occurred_at) / 1000),
      event_id: r.id,
      action_source: 'phone_call',
      user_data: { fbc: fbcValue(r.payload.fbclid, r.payload.fbclid_seen_ms) },
    });
    included.push(r.id);
  }
  for (const r of rows.slice(META_MAX_EVENTS)) refused.push({ id: r.id, reason: 'over the batch size' });
  const code = opts.testEventCode && /^[A-Za-z0-9]{4,40}$/.test(opts.testEventCode) ? opts.testEventCode : null;
  const body = data.length
    ? JSON.stringify({ data, ...(code ? { test_event_code: code } : {}), access_token: cfg.token })
    : '';
  return { url: eventsUrl(cfg), body, included, refused };
}

/** Read-only connection check: the dataset's own id, with the token. Sends no event. */
export function buildCheckRequest(cfg: MetaConfig): { url: string; authorization: string } {
  return { url: `${META_GRAPH_HOST}/${cfg.version}/${cfg.datasetId}?fields=id`, authorization: `Bearer ${cfg.token}` };
}

type MetaError = { error?: { message?: string; type?: string; code?: number; error_subcode?: number; fbtrace_id?: string } };

const safeRef = (v: unknown) => (typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,120}$/.test(v) ? v : null);

/** Short, plain error text: status, type, code. Never echoes Meta's message (it can quote the payload). */
function errorText(status: number, e: MetaError['error']): string {
  return `Meta ${status} ${e?.type ?? ''} ${e?.code ?? ''}${e?.error_subcode ? `/${e.error_subcode}` : ''}`
    .replace(/[^A-Za-z0-9 ._:/()-]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

// Graph API codes that are about time or setup, not the row: rate limits
// (4, 17, 32, 613), temporary (1, 2), token (190), permission (10, 200-299).
const RETRY_CODES = new Set([1, 2, 4, 17, 32, 190, 341, 613]);

/**
 * 2xx with events_received → delivered (fbtrace_id kept as the ref).
 * 401/403, 408, 429, 5xx, or a retry code → retry (fixable by setup or
 * time). Other 4xx → invalid (dead at once; the row is wrong).
 */
export async function readEventsResponse(
  res: { status: number; text: () => Promise<string> },
  expected: number,
): Promise<MetaOutcome> {
  const text = await res.text().catch(() => '');
  let j: MetaError & { events_received?: unknown; fbtrace_id?: unknown } = {};
  try {
    j = JSON.parse(text || '{}');
  } catch {
    /* not JSON */
  }
  const ref = safeRef(j.fbtrace_id) ?? safeRef(j.error?.fbtrace_id);
  if (res.status >= 200 && res.status < 300) {
    if (Number(j.events_received) === expected) return { outcome: 'delivered', ref };
    return { outcome: 'retry', error: `Meta ${res.status} received ${Number(j.events_received) || 0} of ${expected}`, ref };
  }
  const error = errorText(res.status, j.error);
  const code = Number(j.error?.code);
  if (res.status === 401 || res.status === 403 || res.status === 408 || res.status === 429 || res.status >= 500
      || RETRY_CODES.has(code) || (code >= 200 && code <= 299)) {
    return { outcome: 'retry', error, ref };
  }
  return { outcome: 'invalid', error, ref };
}

/** Connection check answer: 200 with our dataset id = ok. */
export async function readCheckResponse(res: { status: number; text: () => Promise<string> }, cfg: MetaConfig): Promise<string> {
  const text = await res.text().catch(() => '');
  let j: MetaError & { id?: unknown } = {};
  try {
    j = JSON.parse(text || '{}');
  } catch {
    /* not JSON */
  }
  if (res.status === 200 && String(j.id ?? '') === cfg.datasetId) return 'ok';
  return errorText(res.status, j.error) || `Meta ${res.status}`;
}
