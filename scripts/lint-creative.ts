/**
 * Run the creative linter (lib/lint.ts) on a text file, before anything is
 * recorded or uploaded. Used for script drafts (spec §7: script draft →
 * LINTER → recording checklist).
 *
 *   npm run lint:creative -- path/to/script.txt [--type script|video|image|post|page|email_template|sms_template]
 *                            [--lang en|ka|ru] [--draft]
 *
 * File layout: the copy first. Lines starting "CAPTION:" are on-screen
 * captions. Everything after a line "---END CARD---" is the end card.
 * --draft skips the recording checklist (not done yet for a draft).
 * Exit code 1 when any FAIL remains.
 */
import { readFileSync } from 'node:fs';
import { ASSET_TYPES, LANGUAGES, lintCreative, RULE_TITLE, type AssetType, type Language } from '../lib/lint';

const args = process.argv.slice(2);
const opt = (name: string, fallback: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const file = args.find((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--') && args[i - 1] !== '--draft'));
if (!file) {
  console.error('usage: npm run lint:creative -- <file> [--type script] [--lang en] [--draft]');
  process.exit(2);
}
const assetType = opt('type', 'script') as AssetType;
const language = opt('lang', 'en') as Language;
if (!(ASSET_TYPES as readonly string[]).includes(assetType) || !(LANGUAGES as readonly string[]).includes(language)) {
  console.error(`--type one of ${ASSET_TYPES.join(', ')}; --lang one of ${LANGUAGES.join(', ')}`);
  process.exit(2);
}

const raw = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
const [body, endCard = ''] = raw.split(/^---END CARD---\s*$/m);
const captions: string[] = [];
const copy = body.split('\n').filter((line) => {
  const m = /^CAPTION:\s*(.*)$/.exec(line);
  if (m) captions.push(m[1]);
  return !m;
}).join('\n');

const result = lintCreative({
  assetType, language, content: { copy, captions, endCard }, carrierApproval: 'NONE',
});
const draft = args.includes('--draft');
const findings = draft ? result.findings.filter((f) => !(f.rule === 'CHECKLIST' && f.message.startsWith('Checklist not complete'))) : result.findings;
const fails = findings.filter((f) => f.severity === 'fail');

for (const f of findings) {
  console.log(`${f.severity === 'fail' ? 'FAIL' : 'note'} ${f.rule} ${RULE_TITLE[f.rule] ?? ''}: ${f.message}${f.excerpt ? `\n     “${f.excerpt}”` : ''}`);
}
console.log(fails.length === 0 ? `PASS (${result.version}${draft ? ', checklist skipped' : ''})` : `${fails.length} FAIL (${result.version})`);
process.exit(fails.length === 0 ? 0 : 1);
