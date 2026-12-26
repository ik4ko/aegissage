/**
 * Lead pipeline PR-07: agent quick forms (call, SOA, application).
 * The database half (CHECKs, triggers, qualified_call, events) is covered by
 * npm run test:lp-db (test_forms.sql).
 *
 *   node --experimental-strip-types --no-warnings scripts/test-lp-agent-forms.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const F = await import('../lib/lp/agent-forms.ts');

let passed = 0;
const test = (name, fn) => {
  fn();
  passed++;
  console.log(`ok - ${name}`);
};

const KEY = '3f1c2a4e-1111-4222-8333-444455556666';
const LEAD = '9a1c2a4e-1111-4222-8333-444455556666';
const SOA = '7b1c2a4e-1111-4222-8333-444455556666';
const fd = (fields) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) for (const x of [v].flat()) f.append(k, x);
  return f;
};
const call = (over = {}) => fd({
  key: KEY, lead: LEAD, line: 'public', direction: 'outbound', started: '2026-12-22T10:05',
  minutes: '2', seconds: '5', talked: 'yes', ab: 'yes', zip: 'yes', ...over,
});

// ── Eastern time ─────────────────────────────────────────────────────────
test('ET winter: 10:05 EST = 15:05 UTC', () => {
  assert.equal(F.etLocalToIso('2026-12-22T10:05'), '2026-12-22T15:05:00.000Z');
});
test('ET summer: 10:05 EDT = 14:05 UTC', () => {
  assert.equal(F.etLocalToIso('2026-07-01T10:05'), '2026-07-01T14:05:00.000Z');
});
test('ET: spring-forward gap (02:30 on Mar 8 2026) is not a real time', () => {
  assert.equal(F.etLocalToIso('2026-03-08T02:30'), null);
});
test('ET: malformed → null', () => {
  assert.equal(F.etLocalToIso('2026-12-22 10:05'), null);
  assert.equal(F.etLocalToIso('2026-13-01T10:05'), null);
});
test('ET round trip for the form default', () => {
  assert.equal(F.isoToEtLocal(new Date('2026-12-22T15:05:00Z')), '2026-12-22T10:05');
  assert.equal(F.etLocalToIso(F.isoToEtLocal(new Date('2026-07-01T14:05:00Z'))), '2026-07-01T14:05:00.000Z');
});

// ── call form ────────────────────────────────────────────────────────────
test('public-line call → triage payload, seconds summed', () => {
  const r = F.parseCallForm(call());
  assert.ok(r.ok);
  assert.deepEqual(r.payload, {
    key: KEY, lead: LEAD, line: 'public', direction: 'outbound', started_at: '2026-12-22T15:05:00.000Z',
    duration_seconds: 125, connected_human: true, caller_confirmed_ab: true, zip_in_scope: true, call_class: 'triage',
  });
});
test('not asked → null (not qualified), not "no"', () => {
  const r = F.parseCallForm(call({ ab: 'not_asked' }));
  assert.ok(r.ok);
  assert.equal(r.payload.caller_confirmed_ab, null);
});
test('ACCEPTANCE (form half): sales call without an SOA is refused', () => {
  const r = F.parseCallForm(call({ line: 'sales', call_class: 'marketing_sales', disclaimer_at: '20' }));
  assert.deepEqual(r, { ok: false, code: 'sales_needs_soa' });
  assert.match(F.formErrorText(r.code), /Scope of Appointment on file first/);
});
test('sales call with SOA and disclaimer at 25 s before benefits at 180 s → ok', () => {
  const r = F.parseCallForm(call({ line: 'sales', call_class: 'marketing_sales', soa: SOA, disclaimer_at: '25',
    benefits_at: '180', minutes: '15', seconds: '0', recording_ref: 'SF-REC-1' }));
  assert.ok(r.ok);
  assert.equal(r.payload.soa_id, SOA);
  assert.equal(r.payload.disclaimer_stated_at_seconds, 25);
  assert.equal(r.payload.benefits_discussed_at_seconds, 180);
  assert.equal(r.payload.recording_ref, 'SF-REC-1');
});
test('disclaimer after 60 s or after benefits → refused', () => {
  const base = { line: 'sales', call_class: 'marketing_sales', soa: SOA, minutes: '10' };
  assert.deepEqual(F.parseCallForm(call({ ...base, disclaimer_at: '61' })), { ok: false, code: 'sales_disclaimer' });
  assert.deepEqual(F.parseCallForm(call({ ...base, disclaimer_at: '40', benefits_at: '30' })), { ok: false, code: 'sales_disclaimer' });
  assert.deepEqual(F.parseCallForm(call({ ...base })), { ok: false, code: 'sales_disclaimer' });
});
test('public line with sales fields filled → shown as a mistake, not dropped', () => {
  assert.deepEqual(F.parseCallForm(call({ disclaimer_at: '20' })), { ok: false, code: 'public_is_triage' });
  assert.deepEqual(F.parseCallForm(call({ soa: SOA })), { ok: false, code: 'public_is_triage' });
  assert.deepEqual(F.parseCallForm(call({ call_class: 'marketing_sales' })), { ok: false, code: 'public_is_triage' });
});
test('recorded line needs a kind of call', () => {
  assert.deepEqual(F.parseCallForm(call({ line: 'sales', soa: SOA, disclaimer_at: '20' })), { ok: false, code: 'bad_class' });
});
test('extra field (a notes box) → refused (C-06)', () => {
  assert.deepEqual(F.parseCallForm(call({ notes: 'has diabetes' })), { ok: false, code: 'extra_field' });
});
test('Next.js $ACTION fields are ignored', () => {
  assert.ok(F.parseCallForm(call({ '$ACTION_ID_abc': '' })).ok);
});
test('reference with spaces (a sentence) → refused', () => {
  assert.deepEqual(F.parseCallForm(call({ line: 'sales', call_class: 'enrollment', soa: SOA, disclaimer_at: '20',
    minutes: '5', recording_ref: 'has diabetes' })), { ok: false, code: 'bad_ref' });
});
test('talked is required; seconds 0–59', () => {
  assert.deepEqual(F.parseCallForm(call({ talked: '' })), { ok: false, code: 'bad_connected' });
  assert.deepEqual(F.parseCallForm(call({ seconds: '75' })), { ok: false, code: 'bad_duration' });
});

// ── SOA form ─────────────────────────────────────────────────────────────
const soa = (over = {}) => fd({ key: KEY, lead: LEAD, method: 'verbal_recorded', scope: ['MAPD', 'PDP'],
  captured: '2026-12-22T10:00', storage: 'sunfire', ...over });
test('SOA → payload with scope list', () => {
  const r = F.parseSoaForm(soa());
  assert.ok(r.ok);
  assert.deepEqual(r.payload, { key: KEY, lead: LEAD, method: 'verbal_recorded', products_scope: ['MAPD', 'PDP'],
    captured_at: '2026-12-22T15:00:00.000Z', storage_location: 'sunfire' });
});
test('SOA: no scope / unknown scope / recorded SOA on paper → refused', () => {
  assert.deepEqual(F.parseSoaForm(soa({ scope: [] })), { ok: false, code: 'bad_scope' });
  assert.deepEqual(F.parseSoaForm(soa({ scope: ['MAPD', 'LIFE'] })), { ok: false, code: 'bad_scope' });
  assert.deepEqual(F.parseSoaForm(soa({ storage: 'paper_file' })), { ok: false, code: 'bad_storage' });
});

// ── application form ─────────────────────────────────────────────────────
const enr = (over = {}) => fd({ key: KEY, lead: LEAD, carrier: 'Example Health', product_type: 'MAPD',
  status: 'submitted', submitted: '2026-12-22T11:00', ...over });
test('application → payload', () => {
  const r = F.parseEnrollmentForm(enr({ app_ref: 'APP-1' }));
  assert.ok(r.ok);
  assert.deepEqual(r.payload, { key: KEY, lead: LEAD, carrier: 'Example Health', product_type: 'MAPD',
    status: 'submitted', chargeback_flag: false, application_submitted_at: '2026-12-22T16:00:00.000Z', sunfire_app_ref: 'APP-1' });
});
test('application: effective needs a date; carrier cannot hold a sentence', () => {
  assert.deepEqual(F.parseEnrollmentForm(enr({ status: 'effective' })), { ok: false, code: 'needs_effective' });
  assert.deepEqual(F.parseEnrollmentForm(enr({ carrier: 'Has COPD, wants cheap plan' })), { ok: false, code: 'bad_carrier' });
  assert.deepEqual(F.parseEnrollmentForm(enr({ product_type: 'LIFE' })), { ok: false, code: 'bad_product' });
});

// ── database refusals → plain words ──────────────────────────────────────
test('database error codes map to plain sentences', () => {
  assert.equal(F.errorCode('sales_needs_soa: record the Scope of Appointment before logging a recorded-line call'), 'sales_needs_soa');
  assert.equal(F.errorCode('new row for relation "calls" violates check constraint "sales_needs_soa"'), 'sales_needs_soa');
  assert.equal(F.errorCode('enrollment_needs_soa: record a Scope of Appointment that covers Part D first'), 'enrollment_needs_soa');
  assert.equal(F.errorCode('something else'), 'error');
  assert.match(F.formErrorText('error'), /Nothing was saved/);
});

// ── the agent forms have no free-text box (C-06) ─────────────────────────
test('records.tsx: no textarea, only pattern-checked text inputs', () => {
  const src = readFileSync(new URL('../app/admin/lead/[id]/records.tsx', import.meta.url), 'utf8');
  assert.equal(/<textarea\b/i.test(src), false);
  const textInputs = [...src.matchAll(/type="text" name="([a-z_]+)"/g)].map((m) => m[1]).sort();
  assert.deepEqual(textInputs, ['app_ref', 'carrier', 'recording_ref', 'ref']);
});
test('records.tsx never shows a Sunfire phone number', () => {
  const src = readFileSync(new URL('../app/admin/lead/[id]/records.tsx', import.meta.url), 'utf8');
  assert.equal(/\(\d{3}\)\s?\d{3}-\d{4}|\d{3}-\d{3}-\d{4}/.test(src), false);
});

console.log(`\n${passed} lp agent-form checks passed`);
