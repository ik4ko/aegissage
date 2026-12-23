/**
 * Lead pipeline intake (PR-04): the pure decisions in lib/lp/intake.ts.
 * The database half (lp.intake_lead) is covered by npm run test:lp-db.
 *
 *   node --experimental-strip-types --no-warnings scripts/test-lp-intake.mjs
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

const I = await import('../lib/lp/intake.ts');
const { CURRENT_LP_CONSENT } = await import('../lib/lp/consent-text.ts');
const { Encrypter, Decrypter, generateX25519Identity, identityToRecipient } = await import('age-encryption');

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

const NOW = new Date('2026-12-22T15:00:00Z');
const valid = (over = {}) => ({
  intakeKey: randomUUID(),
  fullName: 'Pat Example',
  phone: '(201) 555-0142',
  email: 'pat@example.com',
  zip: '07020',
  partAB: 'yes',
  turning65: false,
  needCategory: 'plan_ending',
  consent: {
    call: true,
    text: false,
    email: true,
    textVersionId: CURRENT_LP_CONSENT.id,
    renderedSha256: I.currentConsentSha256(),
    checkboxDefaultUnchecked: true,
  },
  formStartedAt: NOW.getTime() - 60_000,
  pageUrl: 'https://www.aegissage.com/medicare-coverage-review?utm_source=facebook',
  ...over,
});
const parse = (x) => I.intakeSchema.safeParse(x);
const firstMsg = (x) => parse(x).error?.issues[0]?.message;

// ── schema ─────────────────────────────────────────────────────────────
ok('a valid submission parses', () => assert.equal(parse(valid()).success, true));

ok('strict: an unknown field is refused, not dropped (C-06)', () => {
  for (const extra of ['message', 'medicareNumber', 'dob', 'ssn', 'condition', 'notes']) {
    const r = parse({ ...valid(), [extra]: 'x' });
    assert.equal(r.success, false, extra);
    assert.equal(r.error.issues[0].code, 'unrecognized_keys');
  }
  assert.equal(parse({ ...valid(), consent: { ...valid().consent, marketing: true } }).success, false);
  assert.equal(parse({ ...valid(), attribution: { utm_source: 'x', health: 'y' } }).success, false);
});

ok('Part A/B is required with three fixed answers', () => {
  assert.equal(firstMsg({ ...valid(), partAB: undefined }), 'Please choose Yes, No or Not sure.');
  assert.equal(parse({ ...valid(), partAB: 'maybe' }).success, false);
  for (const a of ['yes', 'no', 'not-sure']) assert.equal(parse({ ...valid(), partAB: a }).success, true);
});

ok('need_category is a fixed list', () => {
  assert.equal(parse({ ...valid(), needCategory: 'diabetes' }).success, false);
});

ok('at least one box; call/text need a phone; email box needs an email', () => {
  const none = { ...valid().consent, call: false, text: false, email: false };
  assert.match(firstMsg({ ...valid(), consent: none }), /at least one box/);
  assert.match(firstMsg({ ...valid(), phone: '' }), /add your phone/);
  assert.match(firstMsg({ ...valid(), email: '' }), /add your email/);
});

ok('K-06: email is dropped when the email box is not checked', () => {
  const r = parse({ ...valid(), consent: { ...valid().consent, email: false } });
  assert.equal(r.success, true);
  assert.equal(r.data.email, '');
});

ok('isTest only with a fictional 555-01xx number', () => {
  assert.equal(parse({ ...valid(), isTest: true }).success, true);
  assert.equal(parse({ ...valid(), isTest: true, phone: '2015551234' }).success, false);
  assert.equal(I.isFictionalPhone('+1 201 555 0199'), true);
  assert.equal(I.isFictionalPhone('201-555-0200'), false);
});

// ── consent text ───────────────────────────────────────────────────────
ok('consent: current version + hash accepted; stale or altered refused', () => {
  assert.deepEqual(I.checkConsentText(parse(valid()).data), { ok: true });
  const stale = parse({ ...valid(), consent: { ...valid().consent, textVersionId: 'old' } }).data;
  assert.equal(I.checkConsentText(stale).reason, 'stale_version');
  const bad = parse({ ...valid(), consent: { ...valid().consent, renderedSha256: '0'.repeat(64) } }).data;
  assert.equal(I.checkConsentText(bad).reason, 'hash_mismatch');
});

ok('consent channels = only the ticked boxes', () => {
  assert.deepEqual(I.consentChannels(parse(valid()).data), ['call', 'email']);
});

// ── geo / fraud / channel ──────────────────────────────────────────────
ok('ZIP → state mirrors lp.state_from_zip', () => {
  assert.equal(I.stateFromZip('07020'), 'NJ');
  assert.equal(I.stateFromZip('11201'), 'NY');
  assert.equal(I.stateFromZip('19103'), 'PA');
  assert.equal(I.stateFromZip('90210'), 'OTHER');
  assert.equal(I.stateFromZip('0702'), null);
  const sql = readFileSync('supabase/migrations/20261222000000_lp_consent_v1_backfill.sql', 'utf8');
  assert.match(sql, /between 70 and 89\s+then 'NJ'/);
  assert.match(sql, /between 150 and 196 then 'PA'/);
});

ok('fraud: under 4 s is too_fast; 4 s or more is not', () => {
  const base = { now: NOW.getTime(), zip: '07020', ip: '203.0.113.5', ipCountry: 'US', ipRegion: 'NJ' };
  assert.deepEqual(I.appFraudFlags({ ...base, formStartedAt: NOW.getTime() - 3999 }), ['too_fast']);
  assert.deepEqual(I.appFraudFlags({ ...base, formStartedAt: NOW.getTime() - 4000 }), []);
});

ok('fraud: non-US IP, far-away region, missing IP; nearby states are fine', () => {
  const base = { now: NOW.getTime(), formStartedAt: 0, zip: '07020', ip: '203.0.113.5' };
  assert.deepEqual(I.appFraudFlags({ ...base, ipCountry: 'CN' }), ['ip_non_us']);
  assert.deepEqual(I.appFraudFlags({ ...base, ipCountry: 'US', ipRegion: 'CA' }), ['ip_state_mismatch']);
  assert.deepEqual(I.appFraudFlags({ ...base, ipCountry: 'US', ipRegion: 'CT' }), []);
  assert.deepEqual(I.appFraudFlags({ ...base, ip: null, ipCountry: 'US', ipRegion: 'NY' }), ['no_ip']);
  // A ZIP outside the area is a geo question, not a fraud signal.
  assert.deepEqual(I.appFraudFlags({ ...base, zip: '90210', ipCountry: 'US', ipRegion: 'CA' }), []);
});

ok('paid traffic and source channel', () => {
  assert.equal(I.isPaidTraffic({ gclid: 'abc' }), true);
  assert.equal(I.isPaidTraffic({ utm_medium: 'paid_social' }), true);
  assert.equal(I.isPaidTraffic({ utm_medium: 'social', fbclid: 'x' }), false);
  assert.equal(I.sourceChannel({ utm_source: 'Facebook!' }), 'facebook');
  assert.equal(I.sourceChannel({ partner_code: 'lib-edgewater' }), 'partner');
  assert.equal(I.sourceChannel(undefined), 'organic');
});

// ── grade (protected scoreLead, unchanged) ─────────────────────────────
ok('grade: plan ending → A; turning 65 → B; costs/other → C', () => {
  const g = (over) => I.gradeLead(parse(valid(over)).data, NOW);
  assert.equal(g({ needCategory: 'plan_ending' }), 'A');
  assert.equal(g({ needCategory: 'new_to_medicare', turning65: true }), 'B');
  assert.equal(g({ needCategory: 'help_with_costs' }), 'C');
  assert.equal(g({ needCategory: 'other' }), 'C');
});

// ── RPC payload ────────────────────────────────────────────────────────
ok('RPC payload: E.164 phone, not_sure mapping, paid flag, test flag, no extra PII', () => {
  const p = parse(valid({ partAB: 'not-sure', foundVia: 'referral', attribution: { gclid: 'g1', utm_source: 'google' } })).data;
  const rpc = I.buildRpcPayload(p, { now: NOW, ip: '203.0.113.5', userAgent: 'UA', fraudFlags: [] });
  assert.equal(rpc.phone, '+12015550142');
  assert.equal(rpc.part_ab, 'not_sure');
  assert.equal(rpc.paid, true);
  assert.equal(rpc.is_test, true, 'fictional number is always a test');
  assert.equal(rpc.attribution.self_reported_source, 'friend_family');
  assert.deepEqual(rpc.consent.channels, ['call', 'email']);
  assert.equal(rpc.intake_path, 'web');
  const keys = Object.keys(rpc).sort().join(',');
  assert.equal(
    keys,
    'attribution,captured_at,consent,email,fraud_flags,full_name,intake_key,intake_path,is_test,language_pref,lead_grade,need_category,paid,part_ab,phone,source_channel,turning_65,zip',
  );
});

// ── spool round trip ───────────────────────────────────────────────────
const identity = await generateX25519Identity();
const recipient = await identityToRecipient(identity);
const rpc = I.buildRpcPayload(parse(valid()).data, { now: NOW, ip: '203.0.113.5', userAgent: 'UA', fraudFlags: [] });
const env = { v: 1, spooled_at: NOW.toISOString(), reason: 'test', rpc };
const e = new Encrypter();
e.addRecipient(recipient);
const ct = await e.encrypt(JSON.stringify(env));
const d = new Decrypter();
d.addIdentity(identity);
const back = JSON.parse(await d.decrypt(ct, 'text'));

ok('spool: ciphertext does not contain the name, phone or email', () => {
  const s = Buffer.from(ct).toString('latin1');
  for (const pii of ['Pat Example', '+12015550142', 'pat@example.com']) assert.equal(s.includes(pii), false);
});
ok('spool: decrypts to the same payload; replay keeps key and capture time', () => {
  const replay = I.toReplayPayload(back);
  assert.equal(replay.intake_path, 'spool_replay');
  assert.equal(replay.intake_key, rpc.intake_key);
  assert.equal(replay.captured_at, rpc.captured_at);
  assert.equal(I.spoolPathFor(rpc), `intake-spool/2026-12-22/${rpc.intake_key}.age`);
  assert.throws(() => I.toReplayPayload({ ...back, v: 2 }));
});

console.log(`\n${passed} lp intake checks passed`);
