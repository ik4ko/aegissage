/**
 * Lead pipeline PR-08: GA4 Measurement Protocol (spec §4, E-01).
 *
 * Pure module: builds the request for one outbox row and reads the answer.
 * lib/lp/measure-run.ts does the fetch and records the result.
 *
 *   payload (written by the lp.on_event_outbox trigger, already stripped):
 *     { event_name, client_id, occurred_at, is_test, params: { source_channel?, campaign?, line? } }
 *
 * - Test events go ONLY to GA4's validation endpoint (/debug/mp/collect):
 *   checked, never collected. Acceptance step 10.
 * - Real events go to /mp/collect. GA4 answers 2xx even for a bad payload,
 *   so the payload is kept to a fixed shape and checked here first.
 * - No PII leaves: the params are an allow-list, and this module refuses any
 *   key or value outside it rather than trusting the database.
 * - non_personalized_ads: true on every event (health-adjacent business).
 */

/** Same GA4 property as the gtag snippet in app/layout.tsx. */
export const GA4_DEFAULT_MEASUREMENT_ID = 'G-VW5X8553VN';

export const GA4_EVENT_NAMES = ['qualify_lead', 'qualified_call'] as const;
const PARAM_KEYS = ['source_channel', 'campaign', 'line'] as const;

export type Ga4Payload = {
  event_name: string;
  client_id: string;
  occurred_at: string;
  is_test: boolean;
  params?: Record<string, unknown>;
};

export type Ga4Request = { url: string; body: string; test: boolean };

export type Ga4Outcome =
  | { outcome: 'delivered' }
  | { outcome: 'retry'; error: string }
  | { outcome: 'invalid'; error: string };

const SAFE_VALUE = /^[A-Za-z0-9 _.:/-]{1,100}$/;

export function validMeasurementId(id: string | undefined | null): id is string {
  return typeof id === 'string' && /^G-[A-Z0-9]{6,12}$/.test(id);
}

export function validApiSecret(secret: string | undefined | null): secret is string {
  return typeof secret === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(secret);
}

/** Returns the request, or a reason the row must never be sent. */
export function buildGa4Request(
  payload: Ga4Payload,
  cfg: { measurementId: string; apiSecret: string },
): Ga4Request | { refused: string } {
  if (!(GA4_EVENT_NAMES as readonly string[]).includes(payload.event_name)) return { refused: 'event name not allow-listed' };
  if (typeof payload.client_id !== 'string' || !/^[0-9a-f-]{36}$/.test(payload.client_id)) return { refused: 'bad client_id' };
  const at = Date.parse(payload.occurred_at);
  if (!Number.isFinite(at)) return { refused: 'bad occurred_at' };

  const params: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(payload.params ?? {})) {
    if (!(PARAM_KEYS as readonly string[]).includes(k)) return { refused: `param ${k} not allow-listed` };
    if (typeof v !== 'string' || !SAFE_VALUE.test(v)) return { refused: `param ${k} has an unsafe value` };
    params[k] = v;
  }
  params.engagement_time_msec = 1;

  const body = JSON.stringify({
    client_id: payload.client_id,
    timestamp_micros: at * 1000,
    non_personalized_ads: true,
    events: [{ name: payload.event_name, params }],
  });
  const path = payload.is_test ? '/debug/mp/collect' : '/mp/collect';
  const qs = new URLSearchParams({ measurement_id: cfg.measurementId, api_secret: cfg.apiSecret });
  return { url: `https://www.google-analytics.com${path}?${qs}`, body, test: payload.is_test };
}

type ValidationMessage = { fieldPath?: string; description?: string; validationCode?: string };

/** Read GA4's answer. Errors keep only a short, plain code (no echo of the payload). */
export async function readGa4Response(res: { status: number; text: () => Promise<string> }, test: boolean): Promise<Ga4Outcome> {
  if (res.status >= 500 || res.status === 429) return { outcome: 'retry', error: `HTTP ${res.status}` };
  if (res.status >= 400) return { outcome: 'invalid', error: `HTTP ${res.status}` };
  if (res.status < 200 || res.status >= 300) return { outcome: 'retry', error: `HTTP ${res.status}` };
  if (!test) return { outcome: 'delivered' };
  let messages: ValidationMessage[] = [];
  try {
    const parsed = JSON.parse((await res.text()) || '{}') as { validationMessages?: ValidationMessage[] };
    messages = Array.isArray(parsed.validationMessages) ? parsed.validationMessages : [];
  } catch {
    return { outcome: 'retry', error: 'validation answer not JSON' };
  }
  if (messages.length === 0) return { outcome: 'delivered' };
  const m = messages[0];
  return { outcome: 'invalid', error: `GA4 validation ${m.validationCode ?? 'error'} ${m.fieldPath ?? ''}`.trim().slice(0, 120) };
}
