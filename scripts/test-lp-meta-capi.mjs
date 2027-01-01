/**
 * Lead pipeline PR-13: Meta Conversions API. Offline: config parsing,
 * request building (fbc only, phone_call, event_id = row id, token in the
 * body), refusals, answers, the read-only connection check, and the
 * measurement tick's Meta step with injected I/O. The database half (the
 * dataset check, switch, claim/result, 167 h, privileges) is
 * test_meta_capi.sql in npm run test:lp-db.
 *
 *   node --experimental-strip-types --no-warnings --import ./scripts/lp-ts-hooks.mjs scripts/test-lp-meta-capi.mjs
 */
import assert from 'node:assert/strict';

const F = await import('../lib/lp/meta-capi.ts');
const M = await import('../lib/lp/measure.ts');

let passed = 0;
const test = async (name, fn) => {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
};

const NOW = Date.parse('2026-12-31T18:00:00.000Z');
const ENV = { META_DATASET_ID: '123456789012345', META_CAPI_TOKEN: 'EAAG-test-token-0123456789abcdef' };
const CFG = F.parseMetaConfig(ENV);
const id = (n) => `7a1c2a4e-1111-4222-8333-${String(n).padStart(12, '0')}`;
const row = (n, over = {}) => ({
  id: id(n),
  attempt: 1,
  payload: {
    event_name: 'qualified_call',
    fbclid: `IwAR-real-click-${n}xyz`,
    fbclid_seen_ms: NOW - 86400_000,
    occurred_at: new Date(NOW - 3600_000).toISOString(),
    is_test: false,
    ...over,
  },
});
const res = (status, body = '') => ({ status, text: async () => body });

// ── config ───────────────────────────────────────────────────────────────
await test('config: dataset digits, token, default Graph version v26.0', () => {
  assert.deepEqual(CFG, { datasetId: '123456789012345', token: ENV.META_CAPI_TOKEN, version: 'v26.0' });
  assert.equal(F.parseMetaConfig({ ...ENV, META_GRAPH_VERSION: 'v27.0' }).version, 'v27.0');
});

await test('config: says what is missing, never guesses', () => {
  assert.deepEqual(F.parseMetaConfig({}).missing, ['META_DATASET_ID', 'META_CAPI_TOKEN']);
  assert.deepEqual(F.parseMetaConfig({ ...ENV, META_DATASET_ID: 'act_123' }).missing, ['META_DATASET_ID']);
  assert.deepEqual(F.parseMetaConfig({ ...ENV, META_CAPI_TOKEN: 'short' }).missing, ['META_CAPI_TOKEN']);
  assert.deepEqual(F.parseMetaConfig({ ...ENV, META_GRAPH_VERSION: 'latest' }).missing, ['META_GRAPH_VERSION']);
});

// ── rows ─────────────────────────────────────────────────────────────────
await test('rows: refused, never fixed (test, extra keys, other events, bad click, too old)', () => {
  assert.equal(F.refuseRow(row(1), NOW), null);
  assert.equal(F.refuseRow(row(1, { is_test: true }), NOW), 'test row: never sent');
  assert.equal(F.refuseRow(row(1, { email: 'a@b.com' }), NOW), 'payload keys not allow-listed');
  assert.equal(F.refuseRow(row(1, { event_name: 'Lead' }), NOW), 'event not allowed');
  assert.equal(F.refuseRow(row(1, { event_name: 'lead_submitted' }), NOW), 'event not allowed');
  assert.equal(F.refuseRow(row(1, { fbclid: 'has space 1234' }), NOW), 'bad fbclid');
  assert.equal(F.refuseRow(row(1, { fbclid_seen_ms: 12 }), NOW), 'bad click time');
  assert.equal(F.refuseRow(row(1, { occurred_at: 'yesterday' }), NOW), 'bad time');
  assert.equal(F.refuseRow(row(1, { occurred_at: new Date(NOW - 7 * 86400_000).toISOString() }), NOW),
    'older than 7 days: Meta no longer accepts it');
  assert.equal(F.refuseRow({ ...row(1), id: 'x' }, NOW), 'bad row id');
});

// ── request ──────────────────────────────────────────────────────────────
await test('request: fbc only, phone_call, event_id = row id, seconds; no PII, no custom_data, token not in URL', () => {
  const r = F.buildEventsRequest([row(1), row(2)], CFG, { now: NOW });
  assert.equal(r.url, 'https://graph.facebook.com/v26.0/123456789012345/events');
  assert.doesNotMatch(r.url, /EAAG/);
  assert.deepEqual(r.included, [id(1), id(2)]);
  const b = JSON.parse(r.body);
  assert.deepEqual(Object.keys(b).sort(), ['access_token', 'data']);
  assert.equal(b.access_token, ENV.META_CAPI_TOKEN);
  assert.deepEqual(b.data[0], {
    event_name: 'qualified_call',
    event_time: Math.floor((NOW - 3600_000) / 1000),
    event_id: id(1),
    action_source: 'phone_call',
    user_data: { fbc: `fb.1.${NOW - 86400_000}.IwAR-real-click-1xyz` },
  });
  for (const e of b.data) {
    assert.deepEqual(Object.keys(e.user_data), ['fbc']);
    assert.equal(e.custom_data, undefined);
    assert.equal(e.event_source_url, undefined);
  }
  assert.doesNotMatch(r.body, /"(em|ph|fn|ln|zp|ct|st|external_id|client_ip_address|client_user_agent)"/);
});

await test('request: refused rows listed; test event code only when valid; empty when nothing fits', () => {
  const r = F.buildEventsRequest([row(1), row(2, { is_test: true })], CFG, { now: NOW, testEventCode: 'TEST12345' });
  assert.deepEqual(r.refused, [{ id: id(2), reason: 'test row: never sent' }]);
  assert.equal(JSON.parse(r.body).test_event_code, 'TEST12345');
  assert.equal(JSON.parse(F.buildEventsRequest([row(1)], CFG, { now: NOW, testEventCode: 'bad code!' }).body).test_event_code, undefined);
  const none = F.buildEventsRequest([row(3, { is_test: true })], CFG, { now: NOW });
  assert.equal(none.body, '');
  assert.deepEqual(none.included, []);
});

await test('connection check: GET the dataset id with a bearer token, no event', async () => {
  const c = F.buildCheckRequest(CFG);
  assert.equal(c.url, 'https://graph.facebook.com/v26.0/123456789012345?fields=id');
  assert.equal(c.authorization, `Bearer ${ENV.META_CAPI_TOKEN}`);
  assert.equal(await F.readCheckResponse(res(200, '{"id":"123456789012345"}'), CFG), 'ok');
  assert.equal(await F.readCheckResponse(res(400, '{"error":{"type":"OAuthException","code":190,"message":"token x"}}'), CFG), 'Meta 400 OAuthException 190');
});

// ── answers ──────────────────────────────────────────────────────────────
await test('answers: 200 + all received delivered (fbtrace ref); partial → retry; errors sorted', async () => {
  assert.deepEqual(await F.readEventsResponse(res(200, '{"events_received":2,"fbtrace_id":"AbC_123"}'), 2), { outcome: 'delivered', ref: 'AbC_123' });
  assert.equal((await F.readEventsResponse(res(200, '{"events_received":1}'), 2)).outcome, 'retry');
  const bad = await F.readEventsResponse(res(400, JSON.stringify({
    error: { message: 'Invalid parameter fbc IwAR-real-click-1xyz', type: 'OAuthException', code: 100, error_subcode: 2804008, fbtrace_id: 'T1' },
  })), 1);
  assert.deepEqual(bad, { outcome: 'invalid', error: 'Meta 400 OAuthException 100/2804008', ref: 'T1' });
  assert.doesNotMatch(bad.error, /IwAR/);
  for (const s of [401, 403, 408, 429, 500, 503]) assert.equal((await F.readEventsResponse(res(s), 1)).outcome, 'retry', String(s));
  for (const code of [4, 17, 190, 613, 200]) {
    assert.equal((await F.readEventsResponse(res(400, JSON.stringify({ error: { code } })), 1)).outcome, 'retry', `code ${code}`);
  }
  assert.equal((await F.readEventsResponse(res(404), 1)).outcome, 'invalid');
});

// ── measurement tick ─────────────────────────────────────────────────────
function fake(over = {}) {
  const calls = { claims: 0, posts: [], records: [] };
  const queue = over.queue ?? [];
  const mt = {
    cfg: CFG,
    testEventCode: over.testEventCode ?? null,
    isOn: async () => over.on ?? true,
    claim: async () => { calls.claims++; return calls.claims === 1 ? queue : []; },
    record: async (rid, out) => { calls.records.push([rid, out.outcome, out.ref ?? null, out.error ?? null]); return out.outcome; },
    post: over.post ?? (async (url, body) => {
      calls.posts.push({ url, body: JSON.parse(body) });
      return res(200, JSON.stringify({ events_received: JSON.parse(body).data.length, fbtrace_id: `tr-${calls.posts.length}` }));
    }),
  };
  const deps = {
    ga4: null, emailReady: false,
    claimGa4: async () => [], recordGa4: async () => 'x', post: async () => res(204),
    deadAlerts: async () => [], evaluateRules: async () => ({ ran: false }),
    claimJob: async () => false, recordJob: async () => {}, claimReport: async () => null,
    sendEmail: async () => ({ status: 'skipped', detail: '' }), log: () => {},
    googleAds: null,
    meta: mt,
  };
  return { deps, calls };
}

await test('tick: off in the database → nothing claimed, nothing sent', async () => {
  const { deps, calls } = fake({ on: false, queue: [row(1)] });
  const s = await M.runMeasure(deps);
  assert.equal(calls.claims, 0);
  assert.deepEqual(s.meta, { configured: true, on: false, sent: 0, retry: 0, invalid: 0 });
});

await test('tick: one request, fbtrace id recorded; a test row refused', async () => {
  const recent = { occurred_at: new Date(Date.now() - 3600_000).toISOString(), fbclid_seen_ms: Date.now() - 7200_000 };
  const { deps, calls } = fake({ queue: [row(1, recent), row(2, recent), row(3, { ...recent, is_test: true })] });
  const s = await M.runMeasure(deps);
  assert.equal(calls.posts.length, 1);
  assert.equal(calls.posts[0].body.data.length, 2);
  assert.deepEqual(calls.records.find((r) => r[0] === id(3)), [id(3), 'invalid', null, 'refused: test row: never sent']);
  assert.deepEqual(calls.records.find((r) => r[0] === id(1)), [id(1), 'delivered', 'tr-1', null]);
  assert.deepEqual(s.meta, { configured: true, on: true, sent: 2, retry: 0, invalid: 1 });
});

await test('tick: a 400 for the batch → sent one by one, only the bad one dies', async () => {
  const recent = { occurred_at: new Date(Date.now() - 3600_000).toISOString(), fbclid_seen_ms: Date.now() - 7200_000 };
  const post = async (url, body) => {
    const b = JSON.parse(body);
    const bad = b.data.some((e) => e.user_data.fbc.includes('click-2'));
    return bad ? res(400, '{"error":{"type":"OAuthException","code":100}}') : res(200, `{"events_received":${b.data.length}}`);
  };
  const { deps, calls } = fake({ queue: [row(1, recent), row(2, recent), row(3, recent)], post });
  const s = await M.runMeasure(deps);
  assert.deepEqual(calls.records.map((r) => [r[0], r[1]]), [[id(1), 'delivered'], [id(2), 'invalid'], [id(3), 'delivered']]);
  assert.deepEqual(s.meta, { configured: true, on: true, sent: 2, retry: 0, invalid: 1 });
});

await test('tick: network error → retry (same event id next time), other steps still run', async () => {
  const recent = { occurred_at: new Date(Date.now() - 3600_000).toISOString(), fbclid_seen_ms: Date.now() - 7200_000 };
  const { deps, calls } = fake({ queue: [row(1, recent)], post: async () => { throw new Error('ECONNRESET'); } });
  const s = await M.runMeasure(deps);
  assert.deepEqual(calls.records, [[id(1), 'retry', null, 'network error']]);
  assert.deepEqual(s.errors, []);
});

await test('tick: not set up (meta null) → nothing happens, summary says so', async () => {
  const { deps } = fake();
  deps.meta = null;
  const s = await M.runMeasure(deps);
  assert.deepEqual(s.meta, { configured: false, on: false, sent: 0, retry: 0, invalid: 0 });
});

console.log(`\n${passed} Meta checks passed`);
