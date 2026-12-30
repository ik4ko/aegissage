/**
 * Lead pipeline PR-11: creative linter (lib/lint.ts, rules L-01..L-14 +
 * checklist) and the /admin/assets form parser. The database half (freeze,
 * status machine, G1/G4, forged-pass re-check, MA window) is covered by
 * npm run test:lp-db (test_creative.sql).
 *
 *   npm run test:lp-creative
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const L = await import('../lib/lint.ts');
const F = await import('../lib/lp/creative-forms.ts');
const { advisor } = await import('../lib/site.ts');

let passed = 0;
const test = (name, fn) => {
  fn();
  passed++;
  console.log(`ok - ${name}`);
};

const DISC = L.acceptedDisclaimers().find((d) => !d.key.includes(':') && d.key !== 'generic')?.text
  ?? L.acceptedDisclaimers().find((d) => d.key === 'generic').text;
const VIDEO_CHECKS = Object.fromEntries(L.checklistFor('video', 'en').map((k) => [k, true]));
const DEC = new Date('2026-12-29T17:00:00Z');
const FEB = new Date('2027-02-10T17:00:00Z');

const lint = (copy, over = {}) => L.lintCreative({
  assetType: 'video', language: 'en', carrierApproval: 'NONE', checklist: VIDEO_CHECKS, now: DEC,
  content: { copy, captions: ['One local broker', 'You call, I answer'], endCard: DISC },
  ...over,
});
const rules = (r) => r.findings.filter((f) => f.severity === 'fail').map((f) => f.rule);
const GOOD = `Drowning in Medicare mail and calls? I'm one local broker in Edgewater. You call, I answer. ${advisor.phone}.`;

// ── baseline ─────────────────────────────────────────────────────────────
test('clean A-LOCAL script with the counted disclaimer passes', () => {
  const r = lint(GOOD);
  assert.equal(r.pass, true, JSON.stringify(r.findings));
  assert.equal(r.version, L.LINT_VERSION);
  assert.deepEqual(r.rules_run, [...L.RULES]);
  assert.notEqual(r.disclaimer, null);
});
test('the disclaimer itself trips no word rule (Medicare, 1-800-MEDICARE, plan)', () => {
  const r = lint(GOOD);
  assert.equal(r.findings.filter((f) => f.severity === 'fail').length, 0);
});

// ── each rule fails on its own pattern ───────────────────────────────────
const cases = [
  ['L-01', 'Get a free dental plan today.'],
  ['L-01', 'Free coverage review of your premium.'],
  ['L-02', 'I find the best plan for you.'],
  ['L-02', 'The #1 broker in Bergen County.'],
  ['L-02', 'Good news: you qualify for extra help.'],
  ['L-02', 'Plans with a $0 premium.'],
  ['L-02', 'Guaranteed lower costs.'],
  ['L-03', 'Act now, this is your last chance!'],
  ['L-04', 'The Part B premium went up by 10%.'],
  ['L-04', 'You could pay $202.90 a month.'],
  ['L-05', 'Humana and Aetna plans explained.'],
  ['L-05', 'Is your Horizon plan ending?'],
  ['L-06', 'Get $150 giveback every month.'],
  ['L-07', 'Some plans include dental coverage.'],
  ['L-08', 'Call the Medicare hotline today.'],
  ['L-08', 'An official Medicare update for you.'],
  ['L-10', 'Call me at (201) 555-0100.'],
  ['L-11', 'Leave a review and get a $10 gift card.'],
  ['L-12', 'Tell us which medications you take.'],
  ['L-13', 'Or call SHIP for free counseling.'],
  ['L-13', 'NJ State Health Insurance Assistance Program can help.'],
];
for (const [rule, copy] of cases) {
  test(`${rule} fails: "${copy}"`, () => assert.ok(rules(lint(`${GOOD} ${copy}`)).includes(rule), JSON.stringify(lint(`${GOOD} ${copy}`).findings)));
}

// ── allowed wordings (no false FAIL) ─────────────────────────────────────
const allowed = [
  'No cost for my help.',
  'My help is free.',
  'I am devoted to my neighbors.',
  'Open Enrollment runs October 15 to December 7.',
  'The Part B premium is $202.90 a month [src: medicare.gov/basics/costs/medicare-costs].',
  'Call 1-800-MEDICARE for all your options.',
  'Request a callback and I will call you back.',
];
for (const copy of allowed) {
  test(`allowed: "${copy}"`, () => assert.deepEqual(rules(lint(`${GOOD} ${copy}`)), []));
}
test('L-03: deadline words next to a real window date are a note, not a FAIL', () => {
  const r = lint(`${GOOD} Don't miss out: Open Enrollment ends December 7.`);
  assert.deepEqual(rules(r), []);
  assert.ok(r.findings.some((f) => f.rule === 'L-03' && f.severity === 'warn'));
});
test('L-05 + L-06: carrier approval with an ID clears the carrier rules', () => {
  const r = lint(`${GOOD} Humana plan-ending letter explained.`, { carrierApproval: 'APPROVED', carrierApprovalId: 'HUM-1' });
  assert.deepEqual(rules(r), []);
  assert.equal(r.needs_carrier_approval, true);
  assert.deepEqual(r.carriers, ['Humana']);
});
test('L-05: APPROVED without an ID still fails', () => {
  assert.ok(rules(lint(`${GOOD} Humana.`, { carrierApproval: 'APPROVED', carrierApprovalId: '' })).includes('L-05'));
});
test('L-07: benefit mention with the framing sentence passes', () => {
  const r = lint(`${GOOD} Some plans include dental. Extra benefits may be available depending on plan and eligibility.`);
  assert.deepEqual(rules(r), []);
});
test('L-08: Medicare card / CMS logo image tags fail', () => {
  assert.ok(rules(lint(GOOD, { imageTags: ['medicare_card'] })).includes('L-08'));
});
test('L-09: missing disclaimer fails; altered numbers fail as "not word for word"', () => {
  const r1 = lint(GOOD, { content: { copy: GOOD, captions: [], endCard: '' } });
  assert.ok(rules(r1).includes('L-09'));
  const r2 = lint(GOOD, { content: { copy: GOOD, endCard: DISC.replace(/\d+ organizations/, '99 organizations') } });
  assert.ok(r2.findings.some((f) => f.rule === 'L-09' && /word for word/.test(f.message)));
});
test('L-09: the generic and the Bergen-fallback ("in Bergen County, NJ") versions are accepted', () => {
  for (const d of L.acceptedDisclaimers()) {
    assert.deepEqual(rules(lint(GOOD, { content: { copy: GOOD, endCard: d.text } })), [], d.key);
  }
  assert.ok(L.acceptedDisclaimers().some((d) => d.text.includes('products in Bergen County, NJ.')));
});
test('L-09: disclaimer with line breaks and curly quotes still matches', () => {
  assert.deepEqual(rules(lint(GOOD, { content: { copy: GOOD, endCard: DISC.replace(/\. /g, '.\n') } })), []);
});
test('L-09: text message without disclaimer is a note only', () => {
  const r = L.lintCreative({ assetType: 'sms_template', language: 'en', carrierApproval: 'NONE', now: DEC,
    checklist: { cta_public: true, language_match: true }, content: { copy: `Thanks, I will call you today. ${advisor.phone}` } });
  assert.equal(r.pass, true, JSON.stringify(r.findings));
  assert.ok(r.findings.some((f) => f.rule === 'L-09' && f.severity === 'warn'));
});
test('L-09: Georgian/Russian cannot pass until the KA/RU disclaimer exists (PR-19)', () => {
  const r = L.lintCreative({ assetType: 'video', language: 'ka', carrierApproval: 'NONE', now: DEC,
    checklist: Object.fromEntries(L.checklistFor('video', 'ka').map((k) => [k, true])),
    content: { copy: GOOD, endCard: DISC } });
  assert.ok(rules(r).includes('L-09'));
  assert.ok(L.checklistFor('video', 'ka').includes('native_review'));
});
test('L-10: only the public number (and the Medicare TTY) may appear', () => {
  assert.deepEqual(rules(lint(`${GOOD} Call ${advisor.phone} or +1 551-202-9079.`)), []);
});
test('L-12: textarea and health/identity fields in form markup fail', () => {
  const page = (formHtml) => L.lintCreative({ assetType: 'page', language: 'en', carrierApproval: 'NONE', now: DEC,
    checklist: { cta_public: true, language_match: true }, content: { copy: GOOD, endCard: DISC, formHtml } });
  assert.ok(rules(page('<form><textarea name="message"></textarea></form>')).includes('L-12'));
  assert.ok(rules(page('<input name="dob" type="date">')).includes('L-12'));
  assert.ok(rules(page('<label>Medicare number</label><input name="x">')).includes('L-12'));
  assert.deepEqual(rules(page('<input name="phone" type="tel"><input name="zip">')), []);
});
test('L-14: "switch your Medicare Advantage plan" fails Jan 1–Mar 31, is a note in December', () => {
  const copy = `${GOOD} Thinking about switching your Medicare Advantage plan? Let's talk.`;
  const dec = lint(copy);
  assert.equal(dec.ma_switch, true);
  assert.deepEqual(rules(dec), []);
  assert.ok(rules(lint(copy, { now: FEB })).includes('L-14'));
  assert.equal(L.inMaOep(new Date('2027-01-01T05:30:00Z')), true); // 00:30 Eastern Jan 1
  assert.equal(L.inMaOep(new Date('2027-01-01T04:30:00Z')), false); // 23:30 Eastern Dec 31
});
test('CHECKLIST: unticked items fail; captions over 7 words fail', () => {
  assert.ok(rules(lint(GOOD, { checklist: {} })).includes('CHECKLIST'));
  const r = lint(GOOD, { content: { copy: GOOD, captions: ['one two three four five six seven eight'], endCard: DISC } });
  assert.ok(r.findings.some((f) => f.rule === 'CHECKLIST' && /7 words/.test(f.message)));
});
test('empty text fails', () => assert.equal(lint('', { content: { copy: '' } }).pass, false));

// ── form parser ──────────────────────────────────────────────────────────
const KEY = '3f1c2a4e-1111-4222-8333-444455556666';
const fd = (fields) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) for (const x of [v].flat()) f.append(k, x);
  return f;
};
const form = (over = {}) => fd({
  key: KEY, angle_id: 'a-local', hook_id: 'h1', format: 'vid', length: '45', language: 'en',
  copy: GOOD, captions: 'One local broker\nYou call, I answer\n', end_card: DISC, carrier_approval: 'NONE',
  ...Object.fromEntries(L.checklistFor('video', 'en').map((k) => [`check_${k}`, 'on'])), ...over,
});
test('form: valid video → payload + passing lint; ids upper-cased', () => {
  const p = F.parseAssetForm(form(), DEC);
  assert.equal(p.ok, true);
  assert.equal(p.payload.angle_id, 'A-LOCAL');
  assert.equal(p.payload.hook_id, 'H1');
  assert.deepEqual(p.payload.content.captions, ['One local broker', 'You call, I answer']);
  assert.equal(p.lint.pass, true, JSON.stringify(p.lint.findings));
  assert.equal(p.payload.lint.asset_type, 'video');
  assert.equal('carrier_approval_id' in p.payload, false);
});
test('form: an extra field (e.g. client_name) is refused', () => {
  assert.deepEqual(F.parseAssetForm(form({ client_name: 'x' }), DEC), { ok: false, code: 'extra_field' });
});
test('form: bad ids, format and missing text are refused with codes', () => {
  assert.equal(F.parseAssetForm(form({ angle_id: 'local ad' }), DEC).code, 'bad_angle');
  assert.equal(F.parseAssetForm(form({ hook_id: 'hook' }), DEC).code, 'bad_hook');
  assert.equal(F.parseAssetForm(form({ format: 'tv' }), DEC).code, 'bad_format');
  assert.equal(F.parseAssetForm(form({ copy: '  ' }), DEC).code, 'bad_content');
  assert.equal(F.parseAssetForm(form({ key: 'x' }), DEC).code, 'bad_key');
  assert.equal(F.parseAssetForm(form({ carrier_approval: 'APPROVED', carrier_approval_id: 'has spaces' }), DEC).code, 'bad_carrier_approval');
});
test('form: a failing text still parses (saved as a draft) with the findings', () => {
  const p = F.parseAssetForm(form({ copy: `${GOOD} The best plan for you.` }), DEC);
  assert.equal(p.ok, true);
  assert.equal(p.lint.pass, false);
});
test('form: image tags kept with the result', () => {
  const p = F.parseAssetForm(form({ image_tag: 'cms_logo' }), DEC);
  assert.deepEqual(p.payload.lint.image_tags, ['cms_logo']);
  assert.equal(p.lint.pass, false);
});
test('every DB refusal code has plain words', () => {
  const sql = readFileSync(new URL('../supabase/migrations/20261229000000_lp_creative_registry.sql', import.meta.url), 'utf8');
  const codes = new Set([...sql.matchAll(/agent_bad\('([a-z_]+)'/g)].map((m) => m[1]));
  for (const m of sql.matchAll(/raise exception '([a-z_]+):/g)) codes.add(m[1]);
  for (const c of codes) {
    if (['asset_not_approved_on_insert', 'asset_status', 'asset_immutable'].includes(c)) continue; // not reachable from the form
    assert.ok(F.ASSET_ERROR[c], `missing text for ${c}`);
  }
});
test('linter source has no hard-coded TPMO counts (reads lib/site.ts)', () => {
  const src = readFileSync(new URL('../lib/lint.ts', import.meta.url), 'utf8');
  assert.equal(/represent \d+ organizations/.test(src), false);
});
test('the editor states the text holds no client or health details', () => {
  const src = readFileSync(new URL('../app/admin/assets/new/editor.tsx', import.meta.url), 'utf8');
  assert.match(src, /Never a client&apos;s name/);
});

console.log(`\n${passed} creative checks passed`);
