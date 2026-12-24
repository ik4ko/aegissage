/**
 * Acceptance step 4 (spec §9), run against the BUILT site: every prerendered
 * page's HTML contains the TPMO disclaimer with the correct area counts.
 *
 * For each .next/server/app/**.html it works out the route, asks lib/tpmo.ts
 * which counts that route must state (tpmoAreasFor), renders the expected
 * plain text with lib/lp/tpmo-config.ts, and checks the page text contains it.
 * Because the expected text comes from the same builder that feeds
 * lp.app_config, a pass also proves the database mirror says exactly what the
 * pages say.
 *
 *   npm run build && npm run test:tpmo-html
 *
 * Works on server HTML only: no JavaScript, as a crawler sees the page.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, nextResolve) {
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

const root = path.resolve(new URL('..', import.meta.url).pathname);
const appDir = path.join(root, '.next/server/app');
if (!fs.existsSync(appDir)) {
  console.error('test-tpmo-html: no .next/server/app. Run `npm run build` first.');
  process.exit(1);
}

const { tpmoAreasFor } = await import('../lib/tpmo.ts');
const { renderTpmoDisclaimerText } = await import('../lib/lp/tpmo-config.ts');

/** Routes that are not marketing pages and render no public footer. */
const EXEMPT = [/^\/_not-found$/, /^\/_global-error$/, /^\/admin(\/|$)/];

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function pageText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
      if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/\s+/g, ' ');
}

const files = [];
const walk = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.name.endsWith('.html')) files.push(full);
  }
};
walk(appDir);

let checked = 0;
const failures = [];
const seen = new Map();
for (const file of files) {
  const rel = path.relative(appDir, file).replace(/\.html$/, '').split(path.sep).join('/');
  const route = rel === 'index' ? '/' : `/${rel}`;
  if (EXEMPT.some((re) => re.test(route))) continue;

  const expected = renderTpmoDisclaimerText(tpmoAreasFor(route));
  const text = pageText(fs.readFileSync(file, 'utf8'));
  checked += 1;
  if (!text.includes(expected)) {
    const at = text.indexOf('is not connected with or endorsed by');
    failures.push(
      `${route}\n    expected: ${expected}\n    found:    ${at < 0 ? '(no disclaimer)' : text.slice(Math.max(0, at - 12), at + expected.length)}`,
    );
  }
  const counts = expected.match(/represent (\d+) organizations which offer (\d+) products in ([^.]+)\./);
  const label = counts ? `${counts[1]}/${counts[2]} in ${counts[3]}` : 'count-free wording';
  seen.set(label, (seen.get(label) ?? 0) + 1);
}

assert.ok(checked >= 50, `expected at least 50 prerendered pages, found ${checked}`);
if (failures.length > 0) {
  console.error(`test-tpmo-html: ${failures.length} of ${checked} pages do not carry the expected disclaimer:\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
console.log(`test-tpmo-html: ${checked} pages carry the expected disclaimer`);
for (const [label, n] of [...seen].sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(4)}  ${label}`);
