/**
 * Lead pipeline PR-08: GA4 request building, Google offline CSV, the daily
 * report wording and the measurement tick loop. Offline (a local HTTP
 * server stands in for GA4). The database half (outbox rows, drain,
 * rules, report claim) is covered by npm run test:lp-db (test_measure.sql).
 *
 *   node --experimental-strip-types --no-warnings scripts/test-lp-measure.mjs
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'server-only') return { url: 'data:text/javascript,', shortCircuit: true };
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (specifier.startsWith('.') && !/\.[a-z]+$/.test(specifier)) return nextResolve(`${specifier}.ts`, context);
      throw error;
    }
  },
});

const G = await import('../lib/lp/ga4-mp.ts');
const C = await import('../lib/lp/offline-csv.ts');
const D = await import('../lib/lp/daily-report.ts');
const M = await import('../lib/lp/measure.ts');

let passed = 0;
const test = async (name, fn) => {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
};

const CFG = { measurementId: 'G-VW5X8553VN', apiSecret: 'abcDEF123456_secret' };
const payload = (over = {}) => ({
  event_name: 'qualify_lead',
  client_id: '3f1c2a4e-1111-4222-8333-444455556666',
  occurred_at: '2026-12-26T15:04:05.000Z',
  is_test: false,
  params: { source_channel: 'facebook', campaign: 'plan-ending' },
  ...over,
});

// ── GA4 ──────────────────────────────────────────────────────────────────
await test('GA4: real event → /mp/collect with the fixed body', () => {
  const r = G.buildGa4Request(payload(), CFG);
  assert.ok(!('refused' in r));
  const u = new URL(r.url);
  assert.equal(u.pathname, '/mp/collect');
  assert.equal(u.searchParams.get('measurement_id'), 'G-VW5X8553VN');
  const b = JSON.parse(r.body);
  assert.deepEqual(Object.keys(b).sort(), ['client_id', 'events', 'non_personalized_ads', 'timestamp_micros']);
  assert.equal(b.non_personalized_ads, true);
  assert.equal(b.timestamp_micros, Date.parse('2026-12-26T15:04:05.000Z') * 1000);
  assert.deepEqual(b.events, [{ name: 'qualify_lead', params: { source_channel: 'facebook', campaign: 'plan-ending', engagement_time_msec: 1 } }]);
});

await test('GA4: test event → validation endpoint only (step 10)', () => {
  const r = G.buildGa4Request(payload({ is_test: true }), CFG);
  assert.equal(new URL(r.url).pathname, '/debug/mp/collect');
  assert.equal(r.test, true);
});

await test('GA4: refuses anything outside the allow-list', () => {
  assert.match(G.buildGa4Request(payload({ event_name: 'generate_lead' }), CFG).refused, /not allow-listed/);
  assert.match(G.buildGa4Request(payload({ params: { email: 'a@b.com' } }), CFG).refused, /email not allow-listed/);
  assert.match(G.buildGa4Request(payload({ params: { campaign: 'x@y.com' } }), CFG).refused, /unsafe value/);
  assert.match(G.buildGa4Request(payload({ params: { campaign: 7 } }), CFG).refused, /unsafe value/);
  assert.match(G.buildGa4Request(payload({ client_id: '+12015550100' }), CFG).refused, /client_id/);
});

await test('GA4: answers read as delivered / retry / invalid', async () => {
  const res = (status, body = '') => ({ status, text: async () => body });
  assert.deepEqual(await G.readGa4Response(res(204), false), { outcome: 'delivered' });
  assert.deepEqual(await G.readGa4Response(res(503), false), { outcome: 'retry', error: 'HTTP 503' });
  assert.deepEqual(await G.readGa4Response(res(429), false), { outcome: 'retry', error: 'HTTP 429' });
  assert.deepEqual(await G.readGa4Response(res(400), false), { outcome: 'invalid', error: 'HTTP 400' });
  assert.deepEqual(await G.readGa4Response(res(200, '{"validationMessages":[]}'), true), { outcome: 'delivered' });
  const bad = await G.readGa4Response(
    res(200, '{"validationMessages":[{"fieldPath":"events[0].name","description":"x","validationCode":"NAME_RESERVED"}]}'),
    true,
  );
  assert.equal(bad.outcome, 'invalid');
  assert.match(bad.error, /NAME_RESERVED events\[0\]\.name/);
});

await test('GA4: id and secret checks', () => {
  assert.ok(G.validMeasurementId('G-VW5X8553VN'));
  assert.ok(!G.validMeasurementId('UA-123'));
  assert.ok(G.validApiSecret('abcDEF123456_secret'));
  assert.ok(!G.validApiSecret('short'));
  assert.ok(!G.validApiSecret(undefined));
});

// ── Google offline CSV ───────────────────────────────────────────────────
await test('CSV: Google "conversions from clicks" layout, New York time', () => {
  const { csv, included, skipped } = C.buildOfflineCsv([
    { id: 'a', conversion: 'qualified_call', gclid: 'ReAl-GcLiD-0002abcd', occurred_at: '2026-12-26T15:04:05Z', value: 0, currency: 'USD' },
    { id: 'b', conversion: 'lead_submitted', gclid: 'ReAl-GcLiD-0002abcd', occurred_at: '2026-07-01T16:00:00Z', value: '0', currency: 'USD' },
  ]);
  assert.equal(skipped, 0);
  assert.deepEqual(included, ['a', 'b']);
  assert.equal(
    csv,
    'Parameters:TimeZone=America/New_York\r\n' +
      'Google Click ID,Conversion Name,Conversion Time,Conversion Value,Conversion Currency\r\n' +
      'ReAl-GcLiD-0002abcd,Qualified call,2026-12-26 10:04:05,0,USD\r\n' +
      'ReAl-GcLiD-0002abcd,Lead,2026-07-01 12:00:00,0,USD\r\n',
  );
});

await test('CSV: bad rows are left out and counted, never fixed (no CSV injection)', () => {
  const { csv, included, skipped } = C.buildOfflineCsv([
    { id: 'x', conversion: 'lead_submitted', gclid: '=HYPERLINK("x")', occurred_at: '2026-12-26T15:04:05Z', value: 0, currency: 'USD' },
    { id: 'y', conversion: 'soa_signed', gclid: 'ReAl-GcLiD-0002abcd', occurred_at: '2026-12-26T15:04:05Z', value: 0, currency: 'USD' },
    { id: 'z', conversion: 'lead_submitted', gclid: 'ReAl-GcLiD-0002abcd', occurred_at: 'nope', value: 0, currency: 'USD' },
  ]);
  assert.equal(skipped, 3);
  assert.deepEqual(included, []);
  assert.ok(!csv.includes('HYPERLINK'));
});

// ── Report ───────────────────────────────────────────────────────────────
const funnel = (over = {}) => ({
  leads_submitted: 4, leads_qualified: 2, connected_calls_60: 3, qualified_calls: 1, soas: 1, applications: 0,
  leads: 4, out_of_geo: 0, fraud_flagged: 0,
  speed: { n: 4, attempted: 4, p50_min: 0.8, p90_min: 4.1667 },
  missed_calls: { inbound: 3, missed: 0 },
  creatives: [{ utm_content: 'A03-H2', submitted: 3, qualified: 2 }, { utm_content: 'A07-H1', submitted: 1, qualified: 0 }],
  spend_usd: null, impressions: null, from: '2026-12-16T14:00:00Z', to: '2026-12-26T05:00:00Z',
  ...over,
});
const rule = (id, over = {}) => ({ rule_id: id, description: `rule ${id}`, fired: false, recommendation: 'ok', value: 0, sample: 10, min_sample: 5, ...over });
const report = (over = {}) => ({
  day: '2026-12-25',
  yesterday: funnel(),
  to_date: funnel({ leads_submitted: 13, leads_qualified: 7, qualified_calls: 3 }),
  experiment: { id: 'EXP-100-TEST', status: 'blocked_acceptance', budget_cap: 100, start_date: null, acceptance_test_passed: false },
  rules: [rule('T-01p', { recommendation: 'no_data', value: null, sample: null }), rule('T-02p', { recommendation: 'below_min_sample', sample: 4, min_sample: 10 }), rule('T-05p')],
  test_events_excluded: 2,
  outbox: { 'ga4:delivered': 5, 'google_offline:skipped_policy': 2 },
  ...over,
});

await test('report: subject format and plain-language lines', () => {
  const e = D.renderDailyReport(report());
  assert.equal(e.subject, 'Aegis daily · 2026-12-25 · 1 QC · No action');
  assert.match(e.text, /Leads \(submitted \/ qualified\)\s+4 \/ 2 \(50%\)\s+13 \/ 7 \(54%\)/);
  assert.match(e.text, /Time to first call p50 \/ p90\s+0:48 \/ 4:10/);
  assert.match(e.text, /p90 SLA 5:00 met/);
  assert.match(e.text, /Spend\s+not recorded\s+not recorded/);
  assert.match(e.text, /under 5 QC: not decision-grade/);
  assert.match(e.text, /Ad with most qualified leads \(to date\)\s+A03-H2: 2 qualified of 3/);
  assert.match(e.text, /Ad with leads but none qualified\s+A07-H1: 1 lead, 0 qualified/);
  assert.match(e.text, /T-01p {2}no data yet/);
  assert.match(e.text, /T-02p {2}waiting for 10 \(have 4\)/);
  assert.match(e.text, /ACTION {2}No action\./);
  assert.match(e.text, /Test events left out yesterday: 2/);
  assert.ok(!e.text.includes('skipped_policy'), 'skipped test rows are not listed as outbox work');
});

await test('report: the worst fired rule decides the action; nothing is changed automatically', () => {
  const e = D.renderDailyReport(report({
    rules: [rule('T-06p', { fired: true, recommendation: 'alert' }), rule('T-03p', { fired: true, recommendation: 'recommend_fix_ops', description: 'More than 20% of public-line calls missed' })],
  }));
  assert.equal(e.subject, 'Aegis daily · 2026-12-25 · 1 QC · Fix call handling');
  assert.match(e.text, /ACTION {2}T-03p: More than 20% of public-line calls missed\. Fix call handling/);
  assert.match(e.text, /nothing was changed/);
});

await test('report: no PII-shaped text, no superlatives, no "free"', () => {
  const e = D.renderDailyReport(report());
  const all = `${e.subject}\n${e.text}`;
  assert.ok(!/@|\+1\d{10}|\b\d{5}\b(?!-)/.test(all.replace(/2026-12-2\d/g, '')), 'no email, phone or ZIP-shaped number');
  assert.ok(!/\b(best|top|#1|free|guaranteed)\b/i.test(all));
});

await test('alerts: rule and dead-letter wording', () => {
  const r = D.renderRuleAlert(rule('T-06p', { fired: true, recommendation: 'alert', value: 0.3, sample: 20, min_sample: 10, comparator: '>', threshold: 0.2 }), '2026-12-26');
  assert.equal(r.subject, 'Aegis rule T-06p fired · Check something');
  assert.match(r.text, /Value: 0\.3 \(> 0\.2\), based on 20 \(minimum 10\)/);
  const d = D.renderDeadAlert({ destination: 'ga4', dead_today: 3, last_error: 'HTTP 400' });
  assert.equal(d.subject, 'Aegis measurement: 3 Google Analytics sends failed today');
  assert.match(d.text, /Leads, calls and consent are not affected/);
});

await test('mm:ss from decimal minutes', () => {
  assert.equal(D.mmss(0.8), '0:48');
  assert.equal(D.mmss(4.1667), '4:10');
  assert.equal(D.mmss(null), '-');
});

// ── the tick loop against a fake GA4 ─────────────────────────────────────
function fakeDeps(over = {}) {
  const calls = { recorded: [], emails: [], jobs: [], claimed: 0 };
  let queue = over.queue ?? [];
  const deps = {
    ga4: CFG,
    emailReady: true,
    claimGa4: async (limit) => { calls.claimed++; const out = queue.slice(0, limit); queue = queue.slice(limit); return out; },
    recordGa4: async (id, out) => { calls.recorded.push([id, out.outcome]); return out.outcome; },
    post: over.post ?? (async () => ({ status: 204, text: async () => '' })),
    deadAlerts: async () => over.dead ?? [],
    evaluateRules: async () => over.rules ?? { ran: false },
    claimJob: async (key) => { calls.jobs.push(['claim', key]); return true; },
    recordJob: async (key, outcome) => { calls.jobs.push([outcome, key]); },
    claimReport: async () => over.report ?? null,
    sendEmail: async (msg) => { calls.emails.push(msg.subject); return { status: 'sent', messageId: 'm1' }; },
    log: () => {},
    ...over.deps,
  };
  return { deps, calls };
}
const claimRow = (id, over = {}) => ({ id, attempt: 1, payload: payload(over) });

await test('tick: sends GA4 rows to a live endpoint and records each result', async () => {
  const hits = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      hits.push({ path: req.url.split('?')[0], body: JSON.parse(body) });
      if (req.url.startsWith('/debug')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"validationMessages":[]}');
      } else {
        res.writeHead(req.url.includes('fail') ? 500 : 204);
        res.end();
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const { deps, calls } = fakeDeps({
    queue: [claimRow('r1'), claimRow('r2', { is_test: true }), claimRow('r3', { params: { email: 'x' } })],
    post: async (url, body) => {
      const u = new URL(url);
      const res = await fetch(`${base}${u.pathname}${u.search}`, { method: 'POST', body });
      return { status: res.status, text: () => res.text() };
    },
  });
  const s = await M.runMeasure(deps);
  server.close();
  assert.deepEqual(calls.recorded, [['r1', 'delivered'], ['r2', 'delivered'], ['r3', 'invalid']]);
  assert.deepEqual(hits.map((h) => h.path), ['/mp/collect', '/debug/mp/collect'], 'refused row never leaves');
  assert.deepEqual(s.ga4, { configured: true, sent: 2, retry: 0, invalid: 1 });
  assert.ok(!JSON.stringify(hits).includes('email'));
});

await test('tick: network error → retry; no GA4 secret → nothing claimed', async () => {
  const a = fakeDeps({ queue: [claimRow('r1')], post: async () => { throw new Error('ECONNRESET https://x?api_secret=abc'); } });
  const s = await M.runMeasure(a.deps);
  assert.deepEqual(a.calls.recorded, [['r1', 'retry']]);
  assert.equal(s.ga4.retry, 1);
  const b = fakeDeps({ queue: [claimRow('r1')], deps: { ga4: null } });
  await M.runMeasure(b.deps);
  assert.equal(b.calls.claimed, 0);
});

await test('tick: rule alerts only for newly fired rules, keyed per rule per day', async () => {
  const { deps, calls } = fakeDeps({
    rules: { ran: true, day: '2026-12-26', rules: [
      rule('T-06p', { fired: true, newly_fired: true, recommendation: 'alert' }),
      rule('T-04p', { fired: true, newly_fired: false, recommendation: 'recommend_pause' }),
      rule('T-02p'),
    ] },
  });
  const s = await M.runMeasure(deps);
  assert.deepEqual(s.rules, { ran: true, fired: 2, alerts: 1 });
  assert.deepEqual(calls.jobs, [['claim', 'rule-alert:T-06p:2026-12-26'], ['sent', 'rule-alert:T-06p:2026-12-26']]);
  assert.deepEqual(calls.emails, ['Aegis rule T-06p fired · Check something']);
});

await test('tick: daily report sent and recorded; dead-letter alert sent', async () => {
  const { deps, calls } = fakeDeps({
    report: { key: 'daily-report:2026-12-25', report: report() },
    dead: [{ key: 'dead-alert:ga4:2026-12-26', destination: 'ga4', dead_today: 1, last_error: 'HTTP 400' }],
  });
  const s = await M.runMeasure(deps);
  assert.equal(s.report, 'sent');
  assert.equal(s.dead_alerts, 1);
  assert.deepEqual(calls.jobs, [['sent', 'dead-alert:ga4:2026-12-26'], ['sent', 'daily-report:2026-12-25']]);
});

await test('tick: no email provider → report and alerts are not claimed (they go out once it is set)', async () => {
  let claimed = false;
  const { deps, calls } = fakeDeps({
    rules: { ran: true, day: '2026-12-26', rules: [rule('T-06p', { fired: true, newly_fired: true, recommendation: 'alert' })] },
    deps: { emailReady: false, claimReport: async () => { claimed = true; return null; }, deadAlerts: async () => { claimed = true; return []; } },
  });
  const s = await M.runMeasure(deps);
  assert.equal(claimed, false);
  assert.deepEqual(calls.jobs, []);
  assert.equal(s.report, 'not_due');
});

await test('tick: one failing step never stops the others', async () => {
  const { deps, calls } = fakeDeps({
    report: { key: 'daily-report:2026-12-25', report: report() },
    deps: { evaluateRules: async () => { throw new Error('db down'); } },
  });
  const s = await M.runMeasure(deps);
  assert.deepEqual(s.errors, ['rules']);
  assert.equal(s.report, 'sent');
  assert.equal(calls.emails.length, 1);
});

console.log(`\n${passed} lead-pipeline measurement checks passed`);
