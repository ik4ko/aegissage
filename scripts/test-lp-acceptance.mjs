/**
 * Lead pipeline PR-09: the pure parts of the acceptance run
 * (lib/lp/acceptance.ts). The database half (lp.acceptance_*) is covered by
 * npm run test:lp-db (test_acceptance.sql). No network.
 *
 *   node --experimental-strip-types --no-warnings scripts/test-lp-acceptance.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'server-only') return { url: 'data:text/javascript,', shortCircuit: true };
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (specifier.startsWith('.') && !/\.[a-z]+$/.test(specifier)) {
        return nextResolve(`${specifier}.ts`, context);
      }
      throw error;
    }
  },
});

const A = await import('../lib/lp/acceptance.ts');
const I = await import('../lib/lp/intake.ts');
const { tpmoAreasFor } = await import('../lib/tpmo.ts');
const { renderTpmoDisclaimerText, buildTpmoCountsConfig } = await import('../lib/lp/tpmo-config.ts');

let passed = 0;
function ok(label, fn) {
  try {
    fn();
  } catch (error) {
    console.error(`  FAIL  ${label}`);
    throw error;
  }
  console.log(`  ok    ${label}`);
  passed += 1;
}

const run = randomUUID();
const now = Date.parse('2026-12-28T15:00:00Z');
const body = A.buildAcceptanceIntake({ runId: run, phone: '+12015550142', baseUrl: 'https://p.vercel.app/', now });

ok('12 steps, numbered 1..12 as in spec §9', () => {
  assert.deepEqual(A.ACCEPTANCE_STEPS.map((s) => s.n), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
});

ok('step 1 body passes the strict intake schema unchanged (no extra field)', () => {
  const r = I.intakeSchema.safeParse(body);
  assert.equal(r.success, true, JSON.stringify(r.error?.issues));
  assert.equal(r.data.intakeKey, run);
});

ok('test body: run id is the intake key, test flag + fictional number, all three boxes', () => {
  assert.equal(body.isTest, true);
  assert.equal(I.isFictionalPhone(body.phone), true);
  assert.deepEqual([body.consent.call, body.consent.text, body.consent.email], [true, true, true]);
  assert.equal(body.consent.checkboxDefaultUnchecked, true);
  const parsed = I.intakeSchema.parse(body);
  assert.deepEqual(I.checkConsentText(parsed), { ok: true }, 'current consent version and hash');
});

ok('test body is not flagged as fraud and grades A (plan ending)', () => {
  const p = I.intakeSchema.parse(body);
  assert.deepEqual(I.appFraudFlags({ formStartedAt: p.formStartedAt, now, zip: p.zip, ip: '203.0.113.1', ipCountry: 'US', ipRegion: 'NJ' }), []);
  assert.equal(I.gradeLead(p, new Date(now)), 'A');
  assert.equal(I.stateFromZip(p.zip), 'NJ');
});

ok('test body: paid (gclid) so the Google offline row is built; gclid fits lp.outbox_gclid()', () => {
  const p = I.intakeSchema.parse(body);
  assert.equal(I.isPaidTraffic(p.attribution), true);
  assert.match(body.attribution.gclid, /^[A-Za-z0-9_-]{10,200}$/);
  assert.match(body.attribution.gclid, /^TeSt-acceptance-/);
});

ok('test email is Aegis Sage\'s own (router answers a test lead only there)', () => {
  assert.match(body.email, /@aegissage\.com$/);
  assert.equal(body.pageUrl, 'https://p.vercel.app/contact');
});

ok('a real-looking number is refused', () => {
  assert.throws(() => A.buildAcceptanceIntake({ runId: run, phone: '+12015552345', baseUrl: 'https://p.vercel.app', now }), /fictional/);
});

ok('step 1 answer: 200 ok passes; spooled or error fails with the reason', () => {
  assert.equal(A.readIntakeAnswer(200, { ok: true }).ok, true);
  const q = A.readIntakeAnswer(200, { ok: true, queued: true });
  assert.equal(q.ok, false);
  assert.match(q.detail, /spooled/);
  assert.match(A.readIntakeAnswer(409, { error: 'This page was updated.' }).detail, /409: This page was updated/);
});

for (const route of A.ACCEPTANCE_FORM_PAGES) {
  ok(`step 4: ${route} with the expected disclaimer passes; other counts fail`, () => {
    const expected = renderTpmoDisclaimerText(tpmoAreasFor(route));
    const html = `<html><body><main>x</main><footer><p>${expected.replace(/'/g, '&#x27;')}</p></footer></body></html>`;
    assert.equal(A.checkPageDisclaimer(route, 200, html).ok, true);
    const wrong = html.replace(/offer (\d+) products/, (_, n) => `offer ${Number(n) + 1} products`);
    if (wrong !== html) assert.equal(A.checkPageDisclaimer(route, 200, wrong).ok, false);
    assert.equal(A.checkPageDisclaimer(route, 404, html).ok, false);
  });
}

ok('step 4: text inside <script> does not count as shown', () => {
  const expected = renderTpmoDisclaimerText(tpmoAreasFor('/contact'));
  assert.equal(A.checkPageDisclaimer('/contact', 200, `<script>${expected}</script>`).ok, false);
});

ok('step 4: database mirror equal to lib/site.ts (key order ignored), and a stale one fails', () => {
  const built = buildTpmoCountsConfig();
  const shuffled = Object.fromEntries(Object.entries(built).reverse());
  assert.equal(A.checkTpmoMirror(JSON.parse(JSON.stringify(shuffled))).ok, true);
  const stale = JSON.parse(JSON.stringify(built));
  const k = Object.keys(stale).find((x) => stale[x]);
  stale[k].products += 1;
  assert.equal(A.checkTpmoMirror(stale).ok, false);
  assert.equal(A.checkTpmoMirror(null).ok, false);
});

ok('step 3: boxes on every page, none checked → ok; a checked or missing box fails', () => {
  const pages = ['/', '/contact'];
  const boxes = [
    { page: '/', label: 'Email me', checked: false },
    { page: '/contact', label: 'Call me', checked: false },
    { page: '/contact', label: 'Text me', checked: false },
  ];
  assert.equal(A.checkConsentBoxes(pages, boxes).ok, true);
  assert.match(A.checkConsentBoxes(pages, boxes).detail, /3 consent boxes, none checked/);
  const r = A.checkConsentBoxes(pages, [...boxes.slice(1), { page: '/', label: 'Email me', checked: true }]);
  assert.equal(r.ok, false);
  assert.match(r.detail, /checked on load: \/ "Email me"/);
  assert.match(A.checkConsentBoxes(pages, boxes.slice(1)).detail, /no consent box found on \//);
});

const lead = randomUUID();
const created = '2026-12-28T15:00:00.400Z';
const t = Math.floor(Date.parse(created) / 1000);
const nd = [
  JSON.stringify({ event: 'open' }),
  'not json',
  JSON.stringify({ event: 'message', time: t + 1, click: `https://www.aegissage.com/admin/lead/${randomUUID()}` }),
  JSON.stringify({ event: 'message', time: t + 3, click: `https://www.aegissage.com/admin/lead/${lead}`, title: 'TEST New lead A' }),
].join('\n');

ok('step 6: the push is matched by its tap link, not by order', () => {
  const m = A.findNtfyPush(nd, lead);
  assert.equal(m.time, t + 3);
  assert.equal(A.findNtfyPush(nd, randomUUID()), null);
});

ok('step 6: within 10 s passes; 11 s or no push fails', () => {
  assert.deepEqual(A.checkNtfyPush({ event: 'message', time: t + 3 }, created), { ok: true, detail: 'ntfy push 3 s after the lead' });
  assert.equal(A.checkNtfyPush({ event: 'message', time: t + 10 }, created).ok, true);
  assert.equal(A.checkNtfyPush({ event: 'message', time: t + 11 }, created).ok, false);
  assert.equal(A.checkNtfyPush(null, created).ok, false);
});

ok('ntfy poll URL: topic encoded, poll mode, since in whole seconds', () => {
  assert.equal(A.ntfyPollUrl('https://ntfy.sh/', 'abc_DEF-123', 1767000000.7), 'https://ntfy.sh/abc_DEF-123/json?poll=1&since=1767000000');
});

ok('summary lists all 12 steps and carries no phone or email', () => {
  const steps = Object.fromEntries(A.ACCEPTANCE_STEPS.map((s) => [String(s.n), { ok: s.n !== 7, detail: s.n === 7 ? 'no allowed Call tap recorded yet' : 'fine' }]));
  const txt = A.formatSummary({ passed: false, run_id: run, steps });
  assert.match(txt, /FAILED/);
  assert.equal(txt.split('\n').filter((l) => /^ {2}(ok {2}|FAIL) {2}/.test(l)).length, 12);
  assert.match(txt, /FAIL {3}7 {2}Call tap/);
  assert.doesNotMatch(txt, /\+1\d{3}55501|@/);
});

ok('the script never prints a secret or the test number', () => {
  const src = readFileSync(new URL('./e2e-synthetic.ts', import.meta.url), 'utf8');
  for (const secret of ['supaKey', 'measureSecret', 'bypass', 'ntfyTopic', 'NTFY_TOKEN']) {
    const printed = src.split('\n').filter((l) => /console\.(log|error)/.test(l) && l.includes(secret));
    assert.deepEqual(printed, [], `${secret} printed`);
  }
  assert.doesNotMatch(src, /console\.(log|error)\([^)]*begin\.phone/);
});

ok('the migration grants the acceptance functions to the service role only', () => {
  const sql = readFileSync(new URL('../supabase/migrations/20261228000000_lp_acceptance.sql', import.meta.url), 'utf8');
  const grants = sql.slice(sql.lastIndexOf('revoke execute on all functions in schema lp'));
  const toAuth = grants.slice(0, grants.indexOf('to authenticated;'));
  assert.doesNotMatch(toAuth, /acceptance_/);
  assert.match(grants, /lp\.acceptance_finish\(uuid, jsonb\)\s+to service_role;/);
});

console.log(`test-lp-acceptance: ${passed} checks passed`);
