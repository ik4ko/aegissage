/**
 * Lead pipeline consent text: the wording in lib/lp/consent-text.ts must be
 * exactly what the migration inserts into lp.consent_text_versions, or every
 * grant from the intake form would fail the database hash check.
 *
 *   node --experimental-strip-types --no-warnings scripts/test-lp-consent.mjs
 *   ... --print-sha   prints the current version's sha256 (used by lp-db-test)
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import {
  CURRENT_LP_CONSENT,
  LP_CONSENT_TEXT_VERSIONS,
  renderConsentText,
} from '../lib/lp/consent-text.ts';

const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

if (process.argv.includes('--print-sha')) {
  process.stdout.write(sha(renderConsentText(CURRENT_LP_CONSENT)));
  process.exit(0);
}

let passed = 0;
const ok = (cond, label) => {
  assert.ok(cond, label);
  passed += 1;
};

const ids = new Set();
for (const v of LP_CONSENT_TEXT_VERSIONS) {
  ok(!ids.has(v.id), `${v.id}: id is unique`);
  ids.add(v.id);

  const text = renderConsentText(v);
  const sql = readFileSync(new URL(`../${v.migration}`, import.meta.url), 'utf8');
  const m = sql.match(new RegExp(`\\('${v.id}',\\s*\\$(\\w+)\\$([\\s\\S]*?)\\$\\1\\$\\)`));
  ok(m, `${v.id}: migration ${v.migration} inserts this id with a dollar-quoted text`);
  ok(m[2] === text, `${v.id}: migration text equals renderConsentText() byte for byte`);

  ok(/Erekle Niniashvili of Aegis Sage/.test(v.intro), `${v.id}: names the one recipient in full`);
  for (const ch of ['call', 'text', 'email']) {
    ok(v.boxes[ch].includes('Erekle Niniashvili of Aegis Sage'), `${v.id}: ${ch} box names the recipient`);
    ok(!/\bfree\b|\$0|qualif|best|guarantee/i.test(v.boxes[ch]), `${v.id}: ${ch} box makes no benefit claim`);
  }
  ok(/STOP/.test(v.boxes.text) && /HELP/.test(v.boxes.text) && /rates may apply/.test(v.boxes.text),
    `${v.id}: text box carries STOP/HELP and rates disclosure`);
  ok(!/text/i.test(v.boxes.call) && !/text/i.test(v.boxes.email), `${v.id}: call and email boxes do not bundle texting`);
  ok(/not a condition of buying/.test(v.footer), `${v.id}: consent is not a condition of purchase`);
  ok(!/Medicare number|Social Security|date of birth/i.test(text), `${v.id}: asks for no Medicare number, SSN or DOB`);
}

// The intake form must not pre-tick anything: no box is "default on".
const src = readFileSync(new URL('../lib/lp/consent-text.ts', import.meta.url), 'utf8');
ok(!/defaultChecked|checked:\s*true/.test(src), 'no default-checked consent in the text module');

console.log(`test-lp-consent: ${passed} checks passed (${CURRENT_LP_CONSENT.id} sha256 ${sha(renderConsentText(CURRENT_LP_CONSENT)).slice(0, 12)}…)`);
