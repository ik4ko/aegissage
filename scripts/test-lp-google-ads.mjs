/**
 * Lead pipeline PR-12: Google Ads offline conversions through the Data
 * Manager API. Offline: request building (GCLID only), answers, sign-in
 * (service-account JWT, OAuth refresh), config parsing and the measurement
 * tick's Google step with injected I/O. The database half (mode switch,
 * claim/result, retry, 90 days, privileges) is test_google_ads.sql in
 * npm run test:lp-db.
 *
 *   node --experimental-strip-types --no-warnings --import ./scripts/lp-ts-hooks.mjs scripts/test-lp-google-ads.mjs
 */
import assert from 'node:assert/strict';
import { createVerify, generateKeyPairSync } from 'node:crypto';

const G = await import('../lib/lp/google-ads-dm.ts');
const M = await import('../lib/lp/measure.ts');

let passed = 0;
const test = async (name, fn) => {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
};

const ENV = {
  GOOGLE_ADS_CUSTOMER_ID: '123-456-7890',
  GOOGLE_ADS_CONVERSION_ACTIONS: JSON.stringify({ lead_submitted: '111', lead_qualified: '222', qualified_call: '333', application_submitted: '444' }),
};
const CFG = G.parseGoogleAdsConfig(ENV);
const id = (n) => `3f1c2a4e-1111-4222-8333-${String(n).padStart(12, '0')}`;
const row = (n, over = {}) => ({
  id: id(n),
  attempt: 1,
  payload: { conversion: 'lead_qualified', gclid: `CjwKCAiA-real-${n}xyz`, occurred_at: '2026-12-29T15:04:05.000Z', value: 0, currency: 'USD', is_test: false, ...over },
});

// ── config ───────────────────────────────────────────────────────────────
await test('config: account digits, four action ids, no login account', () => {
  assert.deepEqual(CFG, { customerId: '1234567890', loginCustomerId: null, actions: { lead_submitted: '111', lead_qualified: '222', qualified_call: '333', application_submitted: '444' } });
  assert.equal(G.parseGoogleAdsConfig({ ...ENV, GOOGLE_ADS_LOGIN_CUSTOMER_ID: '999 888 7777' }).loginCustomerId, '9998887777');
});

await test('config: says what is missing, never guesses', () => {
  assert.deepEqual(G.parseGoogleAdsConfig({}).missing, ['GOOGLE_ADS_CUSTOMER_ID', 'GOOGLE_ADS_CONVERSION_ACTIONS']);
  assert.deepEqual(G.parseGoogleAdsConfig({ ...ENV, GOOGLE_ADS_CONVERSION_ACTIONS: '{"lead_submitted":"111"}' }).missing, ['GOOGLE_ADS_CONVERSION_ACTIONS']);
  assert.deepEqual(G.parseGoogleAdsConfig({ ...ENV, GOOGLE_ADS_CONVERSION_ACTIONS: 'not json' }).missing, ['GOOGLE_ADS_CONVERSION_ACTIONS']);
  const extra = JSON.parse(ENV.GOOGLE_ADS_CONVERSION_ACTIONS);
  extra.purchase = '555';
  assert.deepEqual(G.parseGoogleAdsConfig({ ...ENV, GOOGLE_ADS_CONVERSION_ACTIONS: JSON.stringify(extra) }).missing, ['GOOGLE_ADS_CONVERSION_ACTIONS']);
  assert.deepEqual(G.parseGoogleAdsConfig({ ...ENV, GOOGLE_ADS_CUSTOMER_ID: '12345' }).missing, ['GOOGLE_ADS_CUSTOMER_ID']);
  assert.deepEqual(G.parseGoogleAdsConfig({ ...ENV, GOOGLE_ADS_LOGIN_CUSTOMER_ID: 'abc' }).missing, ['GOOGLE_ADS_LOGIN_CUSTOMER_ID']);
});

// ── rows ─────────────────────────────────────────────────────────────────
await test('rows: refused, never fixed (test, extra keys, bad click id, value, currency, unmapped)', () => {
  assert.equal(G.refuseRow(row(1), CFG), null);
  assert.equal(G.refuseRow(row(1, { is_test: true }), CFG), 'test row: never uploaded');
  assert.equal(G.refuseRow(row(1, { email: 'a@b.com' }), CFG), 'payload keys not allow-listed');
  assert.equal(G.refuseRow(row(1, { gclid: 'x y' }), CFG), 'bad gclid');
  assert.equal(G.refuseRow(row(1, { value: 12 }), CFG), 'value must be 0');
  assert.equal(G.refuseRow(row(1, { currency: 'EUR' }), CFG), 'currency must be USD');
  assert.equal(G.refuseRow(row(1, { conversion: 'purchase' }), CFG), 'conversion not mapped');
  assert.equal(G.refuseRow(row(1, { occurred_at: 'yesterday' }), CFG), 'bad time');
  assert.equal(G.refuseRow({ ...row(1), id: 'abc' }, CFG), 'bad row id');
});

await test('request: GCLID only, one destination, transaction id = row id, no user data or consent claim', () => {
  const req = G.buildIngestRequest([row(1), row(2)], 'lead_qualified', CFG);
  assert.equal(req.url, 'https://datamanager.googleapis.com/v1/events:ingest');
  assert.deepEqual(req.included, [id(1), id(2)]);
  const b = JSON.parse(req.body);
  assert.deepEqual(Object.keys(b).sort(), ['destinations', 'events']);
  assert.deepEqual(b.destinations, [{ operatingAccount: { accountType: 'GOOGLE_ADS', accountId: '1234567890' }, productDestinationId: '222' }]);
  assert.deepEqual(b.events[0], {
    adIdentifiers: { gclid: 'CjwKCAiA-real-1xyz' },
    conversionValue: 0,
    currency: 'USD',
    eventTimestamp: '2026-12-29T15:04:05.000Z',
    transactionId: id(1),
    eventSource: 'WEB',
  });
  assert.doesNotMatch(req.body, /userData|userIdentifiers|emailAddress|phoneNumber|consent|encoding|hashed/i);
});

await test('request: refused rows listed with the reason; a manager account adds loginAccount', () => {
  const cfg = { ...CFG, loginCustomerId: '9998887777' };
  const req = G.buildIngestRequest([row(1), row(2, { is_test: true }), row(3, { conversion: 'qualified_call' })], 'lead_qualified', cfg);
  assert.deepEqual(req.included, [id(1)]);
  assert.deepEqual(req.refused, [{ id: id(2), reason: 'test row: never uploaded' }, { id: id(3), reason: 'wrong conversion for this request' }]);
  assert.deepEqual(JSON.parse(req.body).destinations[0].loginAccount, { accountType: 'GOOGLE_ADS', accountId: '9998887777' });
  const none = G.buildIngestRequest([row(2, { is_test: true })], 'lead_qualified', CFG);
  assert.equal(none.body, '');
  assert.deepEqual(none.included, []);
});

await test('connection check: validateOnly with the fictional click id', () => {
  const r = G.buildCheckRequest('qualified_call', CFG, new Date('2026-12-30T12:00:00Z'));
  const b = JSON.parse(r.body);
  assert.equal(b.validateOnly, true);
  assert.equal(b.destinations[0].productDestinationId, '333');
  assert.equal(b.events[0].adIdentifiers.gclid, G.CHECK_GCLID);
  assert.equal(G.buildCheckRequest('purchase', CFG), null);
});

// ── answers ──────────────────────────────────────────────────────────────
const res = (status, body = '') => ({ status, text: async () => body });
await test('answers: 2xx delivered with requestId; 400 invalid; 401/403/429/5xx retry', async () => {
  assert.deepEqual(await G.readIngestResponse(res(200, '{"requestId":"abc-123_x"}')), { outcome: 'delivered', ref: 'abc-123_x' });
  assert.deepEqual(await G.readIngestResponse(res(200, '{"requestId":"bad id <x>"}')), { outcome: 'delivered', ref: null });
  assert.deepEqual(await G.readIngestResponse(res(200, 'not json')), { outcome: 'delivered', ref: null });
  const bad = await G.readIngestResponse(res(400, JSON.stringify({
    error: { code: 400, status: 'INVALID_ARGUMENT', message: 'gclid CjwKCAiA-real-1xyz is bad',
             details: [{ fieldViolations: [{ field: 'events[0].adIdentifiers.gclid', description: 'CjwKCAiA-real-1xyz' }] }] },
  })));
  assert.equal(bad.outcome, 'invalid');
  assert.equal(bad.error, 'Google 400 INVALID_ARGUMENT events0.adIdentifiers.gclid');
  assert.doesNotMatch(bad.error, /CjwKCAiA/);
  for (const s of [401, 403, 408, 429, 500, 503]) assert.equal((await G.readIngestResponse(res(s))).outcome, 'retry', String(s));
  assert.equal((await G.readIngestResponse(res(404))).outcome, 'invalid');
});

// ── sign-in ──────────────────────────────────────────────────────────────
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
const SA = { type: 'service_account', client_email: 'aegis-dm@aegis-proj.iam.gserviceaccount.com', private_key: pem, project_id: 'x' };

await test('credential: service account JSON (raw or base64), OAuth trio, or nothing', () => {
  const raw = G.parseCredential({ GOOGLE_DM_SERVICE_ACCOUNT_JSON: JSON.stringify(SA) });
  assert.equal(raw.kind, 'service_account');
  assert.equal(raw.sa.client_email, SA.client_email);
  assert.equal(G.parseCredential({ GOOGLE_DM_SERVICE_ACCOUNT_JSON: Buffer.from(JSON.stringify(SA)).toString('base64') }).kind, 'service_account');
  assert.equal(G.parseCredential({ GOOGLE_DM_SERVICE_ACCOUNT_JSON: '{"client_email":"x@gmail.com","private_key":"k"}' }), null);
  assert.equal(G.parseCredential({ GOOGLE_DM_OAUTH_CLIENT_ID: 'a', GOOGLE_DM_OAUTH_CLIENT_SECRET: 'b', GOOGLE_DM_OAUTH_REFRESH_TOKEN: 'c' }).kind, 'oauth');
  assert.equal(G.parseCredential({ GOOGLE_DM_OAUTH_CLIENT_ID: 'a' }), null);
  assert.equal(G.parseCredential({}), null);
});

await test('service account JWT: RS256, datamanager scope, Google token audience, 1 hour, verifiable', () => {
  const jwt = G.serviceAccountAssertion(SA, 1_800_000_000);
  const [h, c, sig] = jwt.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url')), { alg: 'RS256', typ: 'JWT' });
  assert.deepEqual(JSON.parse(Buffer.from(c, 'base64url')), {
    iss: SA.client_email, scope: 'https://www.googleapis.com/auth/datamanager', aud: 'https://oauth2.googleapis.com/token',
    iat: 1_800_000_000, exp: 1_800_003_600,
  });
  const v = createVerify('RSA-SHA256');
  v.update(`${h}.${c}`);
  assert.ok(v.verify(publicKey, Buffer.from(sig, 'base64url')));
});

await test('token request forms and answers', async () => {
  const sa = new URLSearchParams(G.buildTokenRequest({ kind: 'service_account', sa: SA }, 1_800_000_000).body);
  assert.equal(sa.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
  assert.equal(sa.get('assertion').split('.').length, 3);
  const o = new URLSearchParams(G.buildTokenRequest({ kind: 'oauth', oauth: { clientId: 'a', clientSecret: 'b', refreshToken: 'c' } }).body);
  assert.deepEqual(Object.fromEntries(o), { grant_type: 'refresh_token', client_id: 'a', client_secret: 'b', refresh_token: 'c' });
  assert.deepEqual(await G.readTokenResponse(res(200, '{"access_token":"ya29.abcdefghijk","expires_in":3599}')), { token: 'ya29.abcdefghijk' });
  assert.deepEqual(await G.readTokenResponse(res(400, '{"error":"invalid_grant","error_description":"Token has been expired or revoked."}')),
    { error: 'sign-in failed (HTTP 400 invalid_grant)' });
});

// ── tick: the Google step ────────────────────────────────────────────────
function fake(over = {}) {
  const calls = { claims: 0, posts: [], records: [] };
  const queue = over.queue ?? [];
  const g = {
    cfg: CFG,
    offlineMode: async () => over.mode ?? 'api',
    getToken: async () => over.token ?? { token: 'ya29.test-token' },
    claim: async () => { calls.claims++; return calls.claims === 1 ? queue : []; },
    record: async (rid, out) => { calls.records.push([rid, out.outcome, out.ref ?? null, out.error ?? null]); return out.outcome; },
    post: over.post ?? (async (url, body, token) => { calls.posts.push({ url, body: JSON.parse(body), token }); return res(200, `{"requestId":"req-${calls.posts.length}"}`); }),
  };
  const deps = {
    ga4: null, emailReady: false,
    claimGa4: async () => [], recordGa4: async () => 'x', post: async () => res(204),
    deadAlerts: async () => [], evaluateRules: async () => ({ ran: false }),
    claimJob: async () => false, recordJob: async () => {}, claimReport: async () => null,
    sendEmail: async () => ({ status: 'skipped', detail: '' }), log: () => {},
    googleAds: g,
  };
  return { deps, calls, g };
}

await test('tick: csv mode → nothing claimed, nothing sent', async () => {
  const { deps, calls } = fake({ mode: 'csv', queue: [row(1)] });
  const s = await M.runMeasure(deps);
  assert.equal(calls.claims, 0);
  assert.deepEqual(s.google_ads, { configured: true, mode: 'csv', sent: 0, retry: 0, invalid: 0 });
});

await test('tick: sign-in fails → nothing claimed (rows wait, none die)', async () => {
  const { deps, calls } = fake({ token: { error: 'sign-in failed (HTTP 400 invalid_grant)' }, queue: [row(1)] });
  const s = await M.runMeasure(deps);
  assert.equal(calls.claims, 0);
  assert.equal(s.google_ads.error, 'sign-in failed (HTTP 400 invalid_grant)');
  assert.deepEqual(s.errors, []);
});

await test('tick: one request per conversion action, bearer token, requestId recorded; test row refused', async () => {
  const { deps, calls } = fake({ queue: [row(1), row(2, { conversion: 'qualified_call' }), row(3), row(4, { is_test: true })] });
  const s = await M.runMeasure(deps);
  assert.equal(calls.posts.length, 2);
  assert.ok(calls.posts.every((p) => p.token === 'ya29.test-token'));
  assert.deepEqual(calls.posts.map((p) => [p.body.destinations[0].productDestinationId, p.body.events.length]), [['222', 2], ['333', 1]]);
  assert.deepEqual(calls.records.find((r) => r[0] === id(4)), [id(4), 'invalid', null, 'refused: test row: never uploaded']);
  assert.deepEqual(calls.records.find((r) => r[0] === id(1)), [id(1), 'delivered', 'req-1', null]);
  assert.deepEqual(s.google_ads, { configured: true, mode: 'api', sent: 3, retry: 0, invalid: 1 });
});

await test('tick: a 400 for the batch → rows sent one by one, only the bad one dies', async () => {
  const post = async (url, body) => {
    const b = JSON.parse(body);
    const bad = b.events.some((e) => e.adIdentifiers.gclid.includes('real-2'));
    return bad ? res(400, '{"error":{"status":"INVALID_ARGUMENT"}}') : res(200, '{"requestId":"ok"}');
  };
  const { deps, calls } = fake({ queue: [row(1), row(2), row(3)], post });
  const s = await M.runMeasure(deps);
  assert.deepEqual(calls.records.map((r) => [r[0], r[1]]), [[id(1), 'delivered'], [id(2), 'invalid'], [id(3), 'delivered']]);
  assert.deepEqual(s.google_ads, { configured: true, mode: 'api', sent: 2, retry: 0, invalid: 1 });
});

await test('tick: network error → retry (same row id next time), other steps still run', async () => {
  const { deps, calls } = fake({ queue: [row(1)], post: async () => { throw new Error('ECONNRESET'); } });
  const s = await M.runMeasure(deps);
  assert.deepEqual(calls.records, [[id(1), 'retry', null, 'network error']]);
  assert.equal(s.google_ads.retry, 1);
  assert.deepEqual(s.errors, []);
});

await test('tick: not set up (googleAds null) → nothing happens, summary says so', async () => {
  const { deps } = fake();
  deps.googleAds = null;
  const s = await M.runMeasure(deps);
  assert.deepEqual(s.google_ads, { configured: false, mode: null, sent: 0, retry: 0, invalid: 0 });
});

console.log(`\n${passed} Google Ads checks passed`);
