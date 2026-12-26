/**
 * Agent quick forms (lead pipeline PR-07): log a call, record a Scope of
 * Appointment, record an application. Pure module: turns the posted form into
 * the JSON the lp.agent_log_* functions take, and database refusals into plain
 * sentences. The database checks everything again (it is the lock; this is
 * the polite front door), so a bypassed form still cannot store a sales call
 * without an SOA or a disclaimer after 60 seconds.
 *
 * No notes box anywhere (C-06: no health data). The only typed fields are
 * opaque references and the insurance company name, both pattern-checked.
 */
import { z } from 'zod';

export const ET = 'America/New_York';

type FormLike = { get(name: string): FormDataEntryValue | null; getAll(name: string): FormDataEntryValue[] };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const REF_RE = /^[A-Za-z0-9._:/-]{1,64}$/;
export const CARRIER_RE = /^[A-Za-z][A-Za-z0-9 &.'/-]{1,59}$/;

export const SOA_SCOPES = ['MA', 'MAPD', 'PDP', 'DSNP', 'CSNP', 'MEDIGAP', 'DVH'] as const;
export const PRODUCT_TYPES = ['MA', 'MAPD', 'PDP', 'DSNP', 'CSNP', 'MEDIGAP'] as const;
export const ENROLLMENT_STATUSES = ['submitted', 'pending', 'effective', 'cancelled', 'rejected'] as const;

export const SCOPE_LABEL: Record<string, string> = {
  MA: 'Medicare Advantage (Part C)',
  MAPD: 'Medicare Advantage with drug coverage',
  PDP: 'Part D drug plan',
  DSNP: 'Dual-eligible Special Needs Plan',
  CSNP: 'Chronic-condition Special Needs Plan',
  MEDIGAP: 'Medicare Supplement (Medigap)',
  DVH: 'Dental, vision, hearing',
};
export const STATUS_LABEL: Record<string, string> = {
  submitted: 'Submitted',
  pending: 'Pending with the carrier',
  effective: 'Effective (carrier confirmed)',
  cancelled: 'Cancelled',
  rejected: 'Rejected',
};

// ── Eastern time ↔ UTC (agent types wall-clock ET; DST-safe) ─────────────

function etParts(ms: number) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: ET, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(ms));
  const n = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return { y: n('year'), mo: n('month'), d: n('day'), h: n('hour'), mi: n('minute'), s: n('second') };
}

/** "2026-12-22T10:05" read as Eastern time → ISO UTC. null if malformed. */
export function etLocalToIso(local: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(local);
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null;
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  let guess = wall;
  for (let i = 0; i < 2; i++) {
    const p = etParts(guess);
    const asUtc = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s);
    guess = guess + (wall - asUtc);
  }
  const back = etParts(guess);
  if (back.d !== d || back.h !== h || back.mi !== mi) return null; // not a real local time (spring-forward gap)
  return new Date(guess).toISOString();
}

/** A Date → "YYYY-MM-DDTHH:mm" in Eastern time (for datetime-local defaults). */
export function isoToEtLocal(date: Date): string {
  const p = etParts(date.getTime());
  const z2 = (v: number) => String(v).padStart(2, '0');
  return `${p.y}-${z2(p.mo)}-${z2(p.d)}T${z2(p.h)}:${z2(p.mi)}`;
}

// ── parsing helpers ───────────────────────────────────────────────────────

export type Parsed = { ok: true; payload: Record<string, unknown> } | { ok: false; code: string };

const str = (f: FormLike, k: string) => {
  const v = f.get(k);
  return typeof v === 'string' ? v.trim() : '';
};
const optStr = (f: FormLike, k: string) => str(f, k) || null;
const triState = (v: string): boolean | null | undefined =>
  v === 'yes' ? true : v === 'no' ? false : v === 'not_asked' || v === '' ? null : undefined;
const wholeSeconds = (v: string): number | null | undefined => {
  if (v === '') return null;
  if (!/^\d{1,5}$/.test(v)) return undefined;
  return Number(v);
};

/** Only the fields each form posts; anything else is refused (C-06). */
function onlyFields(f: FormLike & { keys?: () => IterableIterator<string> }, allowed: string[]): boolean {
  if (typeof f.keys !== 'function') return true;
  for (const k of f.keys()) if (!allowed.includes(k) && !k.startsWith('$ACTION')) return false;
  return true;
}

const CALL_FIELDS = ['key', 'lead', 'line', 'direction', 'started', 'minutes', 'seconds', 'talked', 'ab', 'zip',
  'call_class', 'soa', 'disclaimer_at', 'benefits_at', 'recording_ref', 'corrects'];
const SOA_FIELDS = ['key', 'lead', 'method', 'scope', 'captured', 'storage', 'ref'];
const ENR_FIELDS = ['key', 'lead', 'carrier', 'product_type', 'status', 'submitted', 'effective_date', 'app_ref',
  'chargeback', 'supersedes'];

const ids = z.object({ key: z.string().regex(UUID_RE), lead: z.string().regex(UUID_RE) });
const optUuid = (v: string | null) => (v === null ? null : UUID_RE.test(v) ? v : undefined);

export function parseCallForm(f: FormLike & { keys?: () => IterableIterator<string> }): Parsed {
  if (!onlyFields(f, CALL_FIELDS)) return { ok: false, code: 'extra_field' };
  const base = ids.safeParse({ key: str(f, 'key'), lead: str(f, 'lead') });
  if (!base.success) return { ok: false, code: 'bad_key' };
  const line = str(f, 'line');
  if (line !== 'public' && line !== 'sales') return { ok: false, code: 'bad_line' };
  const direction = str(f, 'direction');
  if (direction !== 'inbound' && direction !== 'outbound') return { ok: false, code: 'bad_direction' };
  const started = etLocalToIso(str(f, 'started'));
  if (!started) return { ok: false, code: 'bad_time' };
  const minutes = wholeSeconds(str(f, 'minutes'));
  const seconds = wholeSeconds(str(f, 'seconds'));
  if (minutes === undefined || seconds === undefined || (seconds ?? 0) > 59) return { ok: false, code: 'bad_duration' };
  const duration = (minutes ?? 0) * 60 + (seconds ?? 0);
  if (duration > 21600) return { ok: false, code: 'bad_duration' };
  const talked = str(f, 'talked');
  if (talked !== 'yes' && talked !== 'no') return { ok: false, code: 'bad_connected' };
  const ab = triState(str(f, 'ab'));
  const zip = triState(str(f, 'zip'));
  if (ab === undefined || zip === undefined) return { ok: false, code: 'bad_answer' };
  const corrects = optUuid(optStr(f, 'corrects'));
  if (corrects === undefined) return { ok: false, code: 'bad_correction' };

  const payload: Record<string, unknown> = {
    key: base.data.key, lead: base.data.lead, line, direction, started_at: started, duration_seconds: duration,
    connected_human: talked === 'yes', caller_confirmed_ab: ab, zip_in_scope: zip,
  };
  if (corrects) payload.corrects_id = corrects;

  const soa = optStr(f, 'soa');
  const disc = wholeSeconds(str(f, 'disclaimer_at'));
  const ben = wholeSeconds(str(f, 'benefits_at'));
  const ref = optStr(f, 'recording_ref');
  if (disc === undefined || ben === undefined) return { ok: false, code: 'bad_duration' };
  if (ref !== null && !REF_RE.test(ref)) return { ok: false, code: 'bad_ref' };

  if (line === 'public') {
    // C-07: triage only. Sales fields filled in on a public-line call are a
    // mistake to show, not to drop silently.
    if (soa || disc !== null || ben !== null || ref) return { ok: false, code: 'public_is_triage' };
    const cls = str(f, 'call_class');
    if (cls && cls !== 'triage') return { ok: false, code: 'public_is_triage' };
    payload.call_class = 'triage';
    return { ok: true, payload };
  }

  const cls = str(f, 'call_class');
  if (cls !== 'marketing_sales' && cls !== 'enrollment') return { ok: false, code: 'bad_class' };
  if (!soa || !UUID_RE.test(soa)) return { ok: false, code: 'sales_needs_soa' };
  if (disc === null || disc > 60) return { ok: false, code: 'sales_disclaimer' };
  if (ben !== null && disc >= ben) return { ok: false, code: 'sales_disclaimer' };
  if (disc > duration || (ben !== null && ben > duration)) return { ok: false, code: 'bad_duration' };
  Object.assign(payload, { call_class: cls, soa_id: soa, disclaimer_stated_at_seconds: disc });
  if (ben !== null) payload.benefits_discussed_at_seconds = ben;
  if (ref) payload.recording_ref = ref;
  return { ok: true, payload };
}

export function parseSoaForm(f: FormLike & { keys?: () => IterableIterator<string> }): Parsed {
  if (!onlyFields(f, SOA_FIELDS)) return { ok: false, code: 'extra_field' };
  const base = ids.safeParse({ key: str(f, 'key'), lead: str(f, 'lead') });
  if (!base.success) return { ok: false, code: 'bad_key' };
  const method = str(f, 'method');
  if (!['verbal_recorded', 'electronic', 'paper'].includes(method)) return { ok: false, code: 'bad_method' };
  const scope = [...new Set(f.getAll('scope').map(String))];
  if (scope.length === 0 || !scope.every((s) => (SOA_SCOPES as readonly string[]).includes(s))) {
    return { ok: false, code: 'bad_scope' };
  }
  const captured = etLocalToIso(str(f, 'captured'));
  if (!captured) return { ok: false, code: 'bad_time' };
  const storage = str(f, 'storage');
  if (!['sunfire', 'fmo_portal', 'paper_file'].includes(storage)) return { ok: false, code: 'bad_storage' };
  if (method === 'verbal_recorded' && storage === 'paper_file') return { ok: false, code: 'bad_storage' };
  const ref = optStr(f, 'ref');
  if (ref !== null && !REF_RE.test(ref)) return { ok: false, code: 'bad_ref' };
  const payload: Record<string, unknown> = {
    key: base.data.key, lead: base.data.lead, method, products_scope: scope, captured_at: captured, storage_location: storage,
  };
  if (ref) payload.sunfire_ref = ref;
  return { ok: true, payload };
}

export function parseEnrollmentForm(f: FormLike & { keys?: () => IterableIterator<string> }): Parsed {
  if (!onlyFields(f, ENR_FIELDS)) return { ok: false, code: 'extra_field' };
  const base = ids.safeParse({ key: str(f, 'key'), lead: str(f, 'lead') });
  if (!base.success) return { ok: false, code: 'bad_key' };
  const carrier = str(f, 'carrier').replace(/\s+/g, ' ');
  if (!CARRIER_RE.test(carrier)) return { ok: false, code: 'bad_carrier' };
  const productType = str(f, 'product_type');
  if (!(PRODUCT_TYPES as readonly string[]).includes(productType)) return { ok: false, code: 'bad_product' };
  const status = str(f, 'status');
  if (!(ENROLLMENT_STATUSES as readonly string[]).includes(status)) return { ok: false, code: 'bad_status' };
  const submittedRaw = str(f, 'submitted');
  const submitted = submittedRaw ? etLocalToIso(submittedRaw) : null;
  if (submittedRaw && !submitted) return { ok: false, code: 'bad_time' };
  const eff = str(f, 'effective_date');
  if (eff && !/^\d{4}-\d{2}-\d{2}$/.test(eff)) return { ok: false, code: 'bad_time' };
  if (status === 'submitted' && !submitted) return { ok: false, code: 'needs_submitted' };
  if (status === 'effective' && !eff) return { ok: false, code: 'needs_effective' };
  const ref = optStr(f, 'app_ref');
  if (ref !== null && !REF_RE.test(ref)) return { ok: false, code: 'bad_ref' };
  const supersedes = optUuid(optStr(f, 'supersedes'));
  if (supersedes === undefined) return { ok: false, code: 'bad_update' };
  const payload: Record<string, unknown> = {
    key: base.data.key, lead: base.data.lead, carrier, product_type: productType, status,
    chargeback_flag: str(f, 'chargeback') === 'on',
  };
  if (submitted) payload.application_submitted_at = submitted;
  if (eff) payload.effective_date = eff;
  if (ref) payload.sunfire_app_ref = ref;
  if (supersedes) payload.supersedes_id = supersedes;
  return { ok: true, payload };
}

// ── refusals in plain language ────────────────────────────────────────────

export const FORM_ERROR: Record<string, string> = {
  sales_needs_soa: 'A recorded-line call needs a Scope of Appointment on file first. Record the SOA, then log the call.',
  sales_disclaimer: 'The disclaimer must be read within the first 60 seconds and before any plan benefits are discussed.',
  public_is_triage: 'The public line is for triage only: no plan talk, no SOA, no disclaimer timing. Pick "Recorded sales line" if this was the Sunfire call.',
  soa_after_benefits: 'That Scope of Appointment was recorded after plans were discussed on this call.',
  soa_other_person: 'That Scope of Appointment belongs to someone else.',
  enrollment_needs_soa: 'An MA or Part D application needs a Scope of Appointment that covers that type of plan. Record it first.',
  bad_class: 'Say whether the recorded-line call was a sales conversation or an enrollment.',
  bad_line: 'Pick the line.',
  bad_direction: 'Pick who called whom.',
  bad_time: 'Check the date and time.',
  future_time: 'That time is in the future.',
  old_time: 'That date is more than 400 days ago.',
  bad_duration: 'Check the call length and the times into the call.',
  bad_connected: 'Say whether you talked with the person.',
  bad_answer: 'Answer yes, no or not asked.',
  bad_ref: 'References can use letters, digits and . _ : / - only (no sentences).',
  bad_carrier: 'Insurance company name: letters, digits, spaces and & . \' / - only.',
  bad_product: 'Pick the type of plan.',
  bad_status: 'Pick the status.',
  needs_submitted: 'Add when the application was submitted.',
  needs_effective: 'Add the effective date.',
  bad_method: 'Pick how the SOA was agreed.',
  bad_scope: 'Tick at least one type of plan.',
  bad_storage: 'Pick where the SOA is kept (a recorded-call SOA is in Sunfire or the FMO portal).',
  bad_correction: 'Correct only the newest version of a call of this person.',
  bad_update: 'Update only the newest version of an application of this person.',
  redacted: "This person's details were deleted at their request.",
  extra_field: 'The form had an unexpected field. Reload the page.',
  bad_key: 'Reload the page and try again.',
};

/** "sales_needs_soa: record the …" → "sales_needs_soa" (unknown → "error"). */
export function errorCode(message: string | null | undefined): string {
  const m = /^([a-z_]+):/.exec(message ?? '');
  if (m && FORM_ERROR[m[1]]) return m[1];
  if (/sales_needs_soa/.test(message ?? '')) return 'sales_needs_soa';
  if (/sales_disclaimer/.test(message ?? '')) return 'sales_disclaimer';
  if (/public_is_triage/.test(message ?? '')) return 'public_is_triage';
  return 'error';
}

export const formErrorText = (code: string | null | undefined) =>
  (code && FORM_ERROR[code]) || 'That did not go through. Nothing was saved.';

export const EVENT_LABEL: Record<string, string> = {
  lead_submitted: 'Request sent',
  lead_qualified: 'Request qualified',
  call_connected: 'Talked',
  qualified_call: 'Qualified call',
  soa_signed: 'Scope of Appointment',
  application_submitted: 'Application submitted',
  enrollment_effective: 'Coverage effective',
};
