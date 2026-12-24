/**
 * Lead pipeline PR-05: TPMO disclaimer + counts as data.
 *
 *  1. buildTpmoCountsConfig() mirrors tpmoCountsByArea exactly: every area,
 *     nulls stay null, dates and sources carried, recheck = next October 1.
 *  2. The counted wording renders to the exact CY2027 CMS sentence and has no
 *     SHIP referral.
 *  3. The migration seed carries the same disclaimer wording as
 *     lib/lp/tpmo-config.ts, and its counts have the same areas. (If a recount
 *     lands after this migration, the counts differ: that is fine, the daily
 *     sync updates the database. It is printed as a note, not a failure.)
 *  4. No hard-coded counts (acceptance "grep"): outside lib/site.ts no source
 *     file states a count sentence with a literal number, and no file but
 *     lib/site.ts sets organizationCount / productCount.
 *
 *   node --experimental-strip-types --no-warnings scripts/test-lp-tpmo.mjs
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
const { TPMO_AREAS, tpmoCountsByArea } = await import('../lib/site.ts');
const { tpmoAreasFor } = await import('../lib/tpmo.ts');
const cfg = await import('../lib/lp/tpmo-config.ts');

let passed = 0;
const ok = (cond, label) => {
  assert.ok(cond, label);
  passed += 1;
};

// ── 1. counts mirror ──────────────────────────────────────────────────────
const counts = cfg.buildTpmoCountsConfig();
ok(
  JSON.stringify(Object.keys(counts)) === JSON.stringify(Object.keys(TPMO_AREAS)),
  'every TPMO area is in the mirror, in order',
);
for (const key of Object.keys(TPMO_AREAS)) {
  const src = tpmoCountsByArea[key];
  const out = counts[key];
  if (!src) {
    ok(out === null, `${key}: no recount → null (no placeholder, no estimate)`);
    continue;
  }
  ok(out.orgs === src.organizationCount && out.products === src.productCount, `${key}: counts equal lib/site.ts`);
  ok(out.count_date === src.countDate && out.source === src.source, `${key}: date and source carried`);
  ok(/^\d{4}-10-01$/.test(out.recheck) && out.recheck > out.count_date, `${key}: recheck is the next October 1`);
  ok(!/\bmedigap\b(?!.*exclud)/i.test(out.source), `${key}: source does not count Medigap`);
}
ok(cfg.nextRecheck('2026-09-30') === '2026-10-01', 'recheck: Sept 30 → same-year Oct 1');
ok(cfg.nextRecheck('2026-10-01') === '2027-10-01', 'recheck: Oct 1 → next year');
ok(cfg.nextRecheck('2026-12') === '2027-10-01', 'recheck: YYYY-MM supported');

// ── 2. wording ────────────────────────────────────────────────────────────
const CMS =
  'We do not offer every plan available in your area. Currently we represent 5 organizations which offer 37 products in your area. Please contact Medicare.gov or 1-800-MEDICARE to get information on all of your options.';
const rendered = cfg.TPMO_COUNTED_EN.replace('{orgs}', '5').replace('{products}', '37').replace('{scope}', 'your area');
ok(rendered === CMS, 'counted template renders the exact 42 CFR 422.2267(e)(41) CY2027 sentence');
const text = cfg.buildTpmoDisclaimerConfig();
const allWords = [text.en_prefix, text.en_counted, text.en_generic, text.en_suffix].join(' ');
ok(!/\bSHIP\b|state health insurance/i.test(allWords), 'no SHIP referral (removed by the CY2027 rule)');
ok(text.fallback_area in counts && counts[text.fallback_area] !== undefined, 'fallback area is a mirror key');

const bergen = cfg.renderTpmoDisclaimerText(tpmoAreasFor('/'));
const b = tpmoCountsByArea['bergen-nj'];
if (b) {
  ok(bergen.includes(`represent ${b.organizationCount} organizations which offer ${b.productCount} products in your area.`),
    'homepage text states the Bergen counts "in your area"');
  ok(cfg.renderTpmoDisclaimerText(tpmoAreasFor('/answers/medigap-new-jersey')).includes('products in Bergen County, NJ.'),
    'answer page text names Bergen County, NJ');
}
ok(cfg.renderTpmoDisclaimerText([]).includes('Any information we provide is limited to those plans'),
  'no count at all → count-free wording');

// ── 3. migration seed ─────────────────────────────────────────────────────
const sql = fs.readFileSync(path.join(root, 'supabase/migrations/20261224000000_lp_tpmo_config.sql'), 'utf8');
const seedCounts = JSON.parse(sql.match(/\$tpmo_counts\$([\s\S]*?)\$tpmo_counts\$/)[1]);
const seedText = JSON.parse(sql.match(/\$tpmo_text\$([\s\S]*?)\$tpmo_text\$/)[1]);
ok(JSON.stringify(seedText) === JSON.stringify(text), 'migration seed wording equals lib/lp/tpmo-config.ts');
ok(JSON.stringify(Object.keys(seedCounts)) === JSON.stringify(Object.keys(counts)), 'migration seed has the same areas');
if (JSON.stringify(seedCounts) !== JSON.stringify(counts)) {
  console.log('note: lib/site.ts counts differ from the PR-05 seed (a later recount); the daily sync brings the database up to date.');
}

// ── 4. no hard-coded counts ───────────────────────────────────────────────
const SCAN = ['app', 'components', 'lib', 'content', 'public', 'scripts', 'supabase'];
// The SQL test uses a synthetic recount (36) to prove a change is audited.
const SKIP = new Set(['lib/site.ts', 'scripts/test-lp-tpmo.mjs', 'scripts/lp-db-test/test_tpmo.sql']);
const SENTENCE = /represent\s+\d+\s+organi[sz]ations|\d+\s+organi[sz]ations\s+which\s+offer|offer\s+\d+\s+products\s+in\b/i;
const FIELD = /\b(organizationCount|productCount)\s*:\s*\d/;
const offenders = [];
const walk = (dir) => {
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && !entry.name.startsWith('.')) walk(rel);
    } else if (/\.(tsx?|mjs|js|mdx?|txt|json|sql|html)$/.test(entry.name) && !SKIP.has(rel)) {
      const body = fs.readFileSync(path.join(root, rel), 'utf8');
      if (SENTENCE.test(body) || FIELD.test(body)) offenders.push(rel);
    }
  }
};
for (const dir of SCAN) if (fs.existsSync(path.join(root, dir))) walk(dir);
ok(offenders.length === 0, `no hard-coded TPMO counts outside lib/site.ts (found in: ${offenders.join(', ')})`);

console.log(`test-lp-tpmo: ${passed} checks passed`);
