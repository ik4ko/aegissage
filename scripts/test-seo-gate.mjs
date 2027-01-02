/**
 * Lead machine PR-14: SEO page gate (lib/seo-gate.ts), its site adapter
 * (lib/seo-gate-pages.ts) and the page generator (scripts/gen-page.ts).
 *
 *   npm run test:seo-gate
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const G = await import('../lib/seo-gate.ts');
const P = await import('../lib/seo-gate-pages.ts');
const L = await import('../lib/locations.ts');
const Gen = await import('./gen-page.ts');

let passed = 0;
const test = (name, fn) => {
  fn();
  passed++;
  console.log(`ok - ${name}`);
};

const NOW = new Date('2027-01-10T15:00:00Z');
let seed = 1;
/** Deterministic unique prose, so pages do not share 5-word runs by accident. */
function prose(words = 220) {
  const out = [];
  for (let i = 0; i < words; i++) {
    seed = (seed * 48271) % 2147483647;
    out.push(`w${seed.toString(36)}`);
  }
  return out.join(' ');
}

function page(over = {}) {
  const body = over.body ?? prose();
  return {
    path: '/medicare-test-town',
    slug: 'test-town',
    mode: 'enforce',
    state: 'NJ',
    level: 'town',
    isIntent: false,
    body,
    copy: body,
    reviewed: '2027-01-05',
    faqCount: 3,
    faqFromCalls: true,
    sources: [
      { name: 'County office', url: 'https://www.nj.gov/humanservices/doas/assistance/county-offices', checked: '2026-11-17' },
      { name: 'City clerk', url: 'https://www.exampletown.nj.us/clerk', checked: '2026-12-01' },
    ],
    tpmoProblem: null,
    parent: { slug: 'bergen-county', live: true },
    sameCountyTownLinks: 3,
    linksToIntent: true,
    lintFails: [],
    emptyFields: [],
    published: '2027-01-06',
    ...over,
  };
}
const hub = (i, state = 'NJ') => page({ path: `/medicare-hub-${i}`, slug: `hub-${i}`, mode: 'report', state, level: 'hub', parent: null, published: undefined });
const rulesOf = (report, path) => report.pages.find((p) => p.path === path).findings.map((f) => f.rule);

// ── pure gate ────────────────────────────────────────────────────────────
test('a complete generated page passes and is indexable', () => {
  const r = G.runSeoGate([page(), hub(1)], NOW);
  const p = r.pages.find((x) => x.slug === 'test-town');
  assert.equal(p.pass, true, JSON.stringify(p.findings));
  assert.equal(p.indexable, true);
  assert.deepEqual(r.held, []);
});

test('S-01: no review date, a future one, or one over 12 months old fails', () => {
  for (const reviewed of [undefined, '2027-02-01', '2025-12-01', '01/05/2027']) {
    assert.deepEqual(rulesOf(G.runSeoGate([page({ reviewed })], NOW), '/medicare-test-town'), ['S-01'], String(reviewed));
  }
});

test('S-02: federal sites are not local; stale sources do not count; hubs are exempt', () => {
  assert.equal(G.isLocalGov('https://www.nj.gov/x'), true);
  assert.equal(G.isLocalGov('https://www1.nyc.gov/site/dfta/index.page'), true);
  assert.equal(G.isLocalGov('https://www.co.bergen.nj.us/senior-services'), true);
  assert.equal(G.isLocalGov('https://www.phila.gov/departments/'), true);
  for (const u of ['https://www.medicare.gov/x', 'https://www.ssa.gov/locator', 'https://www.va.gov/', 'https://fortleelibrary.org/', 'not a url']) {
    assert.equal(G.isLocalGov(u), false, u);
  }
  const federal = page({ sources: [{ name: 'SSA', url: 'https://www.ssa.gov/locator', checked: '2026-11-17' }, { name: 'Medicare', url: 'https://www.medicare.gov/', checked: '2026-11-17' }] });
  assert.deepEqual(rulesOf(G.runSeoGate([federal], NOW), '/medicare-test-town'), ['S-02']);
  const stale = page({ sources: page().sources.map((s) => ({ ...s, checked: '2025-06-01' })) });
  assert.deepEqual(rulesOf(G.runSeoGate([stale], NOW), '/medicare-test-town'), ['S-02']);
  assert.ok(!rulesOf(G.runSeoGate([page({ level: 'hub', sources: [] })], NOW), '/medicare-test-town').includes('S-02'));
});

test('S-03: a TPMO problem from the adapter fails the page', () => {
  assert.deepEqual(rulesOf(G.runSeoGate([page({ tpmoProblem: 'not in ZIP_ROUTES' })], NOW), '/medicare-test-town'), ['S-03']);
});

test('S-04: fewer than 3 questions, or not from real calls, fails (report-mode pages need only the count)', () => {
  assert.deepEqual(rulesOf(G.runSeoGate([page({ faqCount: 2 })], NOW), '/medicare-test-town'), ['S-04']);
  assert.deepEqual(rulesOf(G.runSeoGate([page({ faqFromCalls: false })], NOW), '/medicare-test-town'), ['S-04']);
  assert.deepEqual(rulesOf(G.runSeoGate([page({ mode: 'report', faqFromCalls: false })], NOW), '/medicare-test-town'), []);
});

test('S-05: a page that copies a sibling with the town name swapped fails; Jaccard is symmetric', () => {
  const base = prose(300);
  const sibling = hub(2);
  sibling.body = base;
  const copy = page({ body: base.replace(/^w\S+/, 'ridgefield') });
  const r = G.runSeoGate([copy, sibling], NOW);
  assert.deepEqual(rulesOf(r, '/medicare-test-town'), ['S-05']);
  assert.match(r.pages[0].findings[0].message, /closest is \/medicare-hub-2/);
  const a = G.shingles('one two three four five six'), b = G.shingles('two three four five six seven');
  assert.equal(G.jaccard(a, b), G.jaccard(b, a));
  assert.equal(G.jaccard(a, b), 1 / 3);
  assert.equal(G.runSeoGate([page({ body: '' , copy: '' })], NOW).pages[0].metrics.unique, 0);
});

test('S-06: orphan, dead parent, fewer than 2 county towns, no intent link', () => {
  assert.deepEqual(rulesOf(G.runSeoGate([page({ parent: null })], NOW), '/medicare-test-town'), ['S-06']);
  assert.deepEqual(rulesOf(G.runSeoGate([page({ parent: { slug: 'x', live: false } })], NOW), '/medicare-test-town'), ['S-06']);
  assert.deepEqual(rulesOf(G.runSeoGate([page({ sameCountyTownLinks: 1 })], NOW), '/medicare-test-town'), ['S-06']);
  assert.deepEqual(rulesOf(G.runSeoGate([page({ linksToIntent: false })], NOW), '/medicare-test-town'), ['S-06']);
  // A town x intent page links up to its town, not across.
  assert.deepEqual(rulesOf(G.runSeoGate([page({ isIntent: true, sameCountyTownLinks: 0 })], NOW), '/medicare-test-town'), []);
});

test('S-07 and S-08: lint fails, placeholders and empty fields fail', () => {
  assert.deepEqual(rulesOf(G.runSeoGate([page({ lintFails: [{ rule: 'L-05', message: 'carrier' }] })], NOW), '/medicare-test-town'), ['S-07']);
  for (const hole of ['TODO write this', 'TBD', '[write the intro]', '{{town}}', 'Verification needed: x']) {
    assert.ok(G.findPlaceholder(`${prose(40)} ${hole}`), hole);
  }
  assert.equal(G.findPlaceholder('Today the county office is open.'), null);
  assert.deepEqual(rulesOf(G.runSeoGate([page({ body: `${prose()} TODO` })], NOW), '/medicare-test-town'), ['S-08']);
  assert.deepEqual(rulesOf(G.runSeoGate([page({ emptyFields: ['metaDescription'] })], NOW), '/medicare-test-town'), ['S-08']);
});

test('S-09: the sixth new page inside 7 days is held; a future date is held; failing pages do not use the week', () => {
  const six = Array.from({ length: 6 }, (_, i) => page({ path: `/medicare-t${i}`, slug: `t${i}`, published: `2027-01-0${i + 1}` }));
  const r = G.runSeoGate(six, NOW);
  assert.deepEqual(r.held, ['/medicare-t5']);
  assert.match(r.pages[5].findings[0].message, /Already 5 new pages/);
  const spread = six.map((p, i) => ({ ...p, published: ['2027-01-01', '2027-01-02', '2027-01-03', '2027-01-04', '2027-01-05', '2027-01-09'][i] }));
  assert.deepEqual(G.runSeoGate(spread, NOW).held, []);
  assert.deepEqual(rulesOf(G.runSeoGate([page({ published: '2027-03-01' })], NOW), '/medicare-test-town'), ['S-09']);
  assert.deepEqual(rulesOf(G.runSeoGate([page({ published: undefined })], NOW), '/medicare-test-town'), ['S-09']);
  const withBad = [page({ path: '/medicare-bad', slug: 'bad', faqCount: 0, published: '2027-01-01' }), ...six.slice(0, 5)];
  assert.deepEqual(G.runSeoGate(withBad, NOW).held, ['/medicare-bad']);
});

test('S-10: a PA page that would push NJ + NY under 80% is held; NJ/NY pages never are', () => {
  const base = [hub(1), hub(2), hub(3), hub(4, 'PA')]; // NJ + NY 75% before the new page
  const pa = page({ state: 'PA' });
  assert.deepEqual(rulesOf(G.runSeoGate([...base, pa], NOW), '/medicare-test-town'), ['S-10']);
  const nj = page({ state: 'NJ' });
  assert.deepEqual(rulesOf(G.runSeoGate([...base, nj], NOW), '/medicare-test-town'), []);
  const many = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => hub(i));
  assert.deepEqual(rulesOf(G.runSeoGate([...many, pa], NOW), '/medicare-test-town'), []);
});

test('report-mode pages that fail stay indexable; enforced failures are held', () => {
  const r = G.runSeoGate([page({ mode: 'report', reviewed: undefined }), page({ path: '/medicare-g', slug: 'g', reviewed: undefined })], NOW);
  assert.equal(r.pages[0].indexable, true);
  assert.equal(r.pages[1].indexable, false);
  assert.deepEqual(r.held, ['/medicare-g']);
  assert.match(G.formatGateReport(r), /HELD {2}\/medicare-g/);
  assert.match(G.formatGateReport(r), /WARN {2}\/medicare-test-town/);
});

// ── the site today ───────────────────────────────────────────────────────
test('every page live before PR-14 stays indexed and in the sitemap', () => {
  const r = P.seoGateReport(NOW);
  assert.equal(r.pages.length, L.locationLandings.length);
  assert.ok(r.pages.every((p) => p.mode === 'report' && p.indexable), 'a hand-written page was held');
  assert.deepEqual(r.held, []);
  for (const l of L.locationLandings) assert.equal(P.isIndexableLocation(l.slug), true, l.slug);
  assert.ok(r.njNyShare >= G.MIN_NJ_NY_SHARE, `NJ+NY ${r.njNyShare}`);
});

test('no live page fails compliance wording (S-07) or has unfinished text (S-08)', () => {
  const bad = P.seoGateReport(NOW).pages.filter((p) => p.findings.some((f) => f.rule === 'S-07' || f.rule === 'S-08'));
  assert.deepEqual(bad.map((p) => `${p.path}: ${p.findings.map((f) => f.message).join(' | ')}`), []);
  assert.equal(P.collectSeoGateFailures(), null);
});

test('no live page has a TPMO problem (S-03) and every live page is at least 40% unique (S-05)', () => {
  const r = P.seoGateReport(NOW);
  for (const p of r.pages) {
    assert.ok(!p.findings.some((f) => f.rule === 'S-03'), `${p.path} S-03`);
    assert.ok(p.metrics.unique >= G.MIN_UNIQUE, `${p.path} ${p.metrics.unique}`);
  }
});

test('gated metadata: live pages unchanged, unknown or draft slugs are noindex', () => {
  const meta = P.gatedLocationMetadata('edgewater');
  assert.equal(meta.robots, undefined);
  assert.deepEqual(meta.alternates, L.locationMetadata('edgewater').alternates);
  assert.deepEqual(P.gatedLocationMetadata('no-such-town').robots, { index: false, follow: false });
});

// ── adapter on real copy ─────────────────────────────────────────────────
const fortLee = L.getLocationLanding('fort-lee');
const gen = (over) => ({ ...fortLee, slug: 'gen-test', generated: { created: '2027-01-05', status: 'published', published: '2027-01-06' }, ...over });

test('page lint: "free" next to a plan word, a carrier name, another phone and SHIP fail', () => {
  const with_ = (text) => P.pageLintFails(gen({ intro: text })).map((f) => f.rule);
  assert.ok(with_('Get a free plan with extra benefits.').includes('L-01'));
  assert.ok(with_('We can enroll you in Humana today.').includes('L-05'));
  assert.ok(with_('Call our sales line 201-555-0199.').includes('L-10'));
  assert.ok(with_('This is the best plan in town.').includes('L-02'));
  assert.ok(with_('Call the official Medicare hotline here.').includes('L-08'));
});

test('page lint exemptions: county office and 1-800-MEDICARE lines, "guaranteed issue"', () => {
  const rules = (text) => P.pageLintFails(gen({ intro: text })).map((f) => f.rule);
  assert.deepEqual(rules('The county office is at 201-336-7400, and 1-800-MEDICARE is 1-800-633-4227.'), []);
  assert.deepEqual(rules('NJSave answers at 1-800-792-9745.'), []);
  assert.deepEqual(rules('In New York, Medigap is sold on a guaranteed-issue basis.'), []);
});

test('adapter: a copied town page is held (S-05 + S-01 + S-04), and the build guard stays quiet without S-07/S-08', () => {
  const clone = gen({});
  const live = [...L.locationLandings, clone];
  const r = G.runSeoGate(live.map((l) => P.toGatePage(l, live)), NOW);
  const p = r.pages.find((x) => x.slug === 'gen-test');
  const rules = new Set(p.findings.map((f) => f.rule));
  for (const rule of ['S-01', 'S-04', 'S-05']) assert.ok(rules.has(rule), rule);
  assert.equal(p.indexable, false);
  assert.ok(r.held.includes('/medicare-gen-test'));
});

test('adapter: a town outside Bergen County must be in ROUTE_TPMO_AREAS and ZIP_ROUTES', () => {
  const hudson = gen({ slug: 'secaucus', parentSlug: 'new-jersey', county: 'Hudson County' });
  assert.match(P.tpmoProblem(hudson), /ZIP_ROUTES/);
  assert.equal(P.tpmoProblem(fortLee), null);
  assert.equal(P.tpmoProblem(L.getLocationLanding('hoboken')), null);
  assert.equal(P.tpmoProblem(L.getLocationLanding('queens')), null);
});

test('adapter: FAQ count matches the FAQPage rule (heading ends in "?" and has an answer)', () => {
  const faqs = fortLee.sections.filter((s) => s.heading.trim().endsWith('?')).length;
  assert.equal(P.faqCount(fortLee), faqs);
  assert.equal(P.faqCount(gen({ sections: [{ heading: 'Why?', paragraphs: [''] }] })), 0);
});

// ── generator ────────────────────────────────────────────────────────────
test('generator: a town draft has structure only, no copy, and a 404 route', () => {
  const plan = Gen.planDraft({ type: 'town', slug: 'ridgefield', name: 'Ridgefield', state: 'NJ', county: 'Bergen County', parent: 'bergen-county' }, L.allLocationLandings, '2027-01-01');
  const e = plan.entry;
  assert.equal(e.generated.status, 'draft');
  assert.equal(e.headline, '');
  assert.deepEqual(e.sections, []);
  assert.deepEqual(e.questions, []);
  assert.equal(e.reviewed, undefined, 'never fills in Erekle\'s review');
  assert.equal(e.faqProvenance, undefined, 'never fills in the call FAQs');
  assert.equal(e.county, undefined, 'a Bergen town sits under the county page');
  assert.deepEqual(e.localHelp.map((x) => x.name), [L.BERGEN_AGING.name, L.SSA_LOCATOR.name]);
  assert.equal(e.relatedAnswers.length, 3);
  assert.match(plan.routeSource, /notFound\(\)/);
  assert.match(plan.routeSource, /gatedLocationMetadata\('ridgefield'\)/);
  assert.equal(plan.routeFile, 'app/(marketing)/medicare-ridgefield/page.tsx');
});

test('generator: a town x intent draft inherits its town, links up, and its default answers include an intent page', () => {
  const plan = Gen.planDraft({ type: 'town-intent', intent: 'turning-65', slug: 'fort-lee-turning-65', parent: 'fort-lee' }, L.allLocationLandings, '2027-01-01');
  assert.equal(plan.entry.linkLabel, 'Turning 65 in Fort Lee');
  assert.equal(plan.entry.county, 'Bergen County');
  assert.equal(plan.entry.parentSlug, 'fort-lee');
  assert.ok(plan.entry.relatedAnswers.includes('turning-65-new-jersey'));
});

test('generator refuses: outside NJ/NY/PA, an existing slug, a missing parent, a bad intent, a non-town intent parent', () => {
  const base = { type: 'town', slug: 'x-town', name: 'X', state: 'NJ', county: 'Bergen County', parent: 'bergen-county' };
  assert.throws(() => Gen.planDraft({ ...base, state: 'CT' }, L.allLocationLandings), /NJ, NY or PA/);
  assert.throws(() => Gen.planDraft({ ...base, slug: 'edgewater' }, L.allLocationLandings), /already exists/);
  assert.throws(() => Gen.planDraft({ ...base, parent: 'nowhere' }, L.allLocationLandings), /not an existing page/);
  assert.throws(() => Gen.planDraft({ ...base, state: 'NY' }, L.allLocationLandings), /is in New Jersey/);
  assert.throws(() => Gen.planDraft({ type: 'town-intent', intent: 'switch', slug: 'y', parent: 'fort-lee' }, L.allLocationLandings), /--intent/);
  assert.throws(() => Gen.planDraft({ type: 'town-intent', intent: 'turning-65', slug: 'y', parent: 'bergen-county' }, L.allLocationLandings), /town page/);
  assert.throws(() => Gen.planDraft({ ...base, slug: 'Bad Slug' }, L.allLocationLandings), /--slug/);
});

test('generator: insert, publish and TPMO route edits are exact', () => {
  const data = readFileSync('lib/generated-locations.ts', 'utf8');
  const plan = Gen.planDraft({ type: 'town', slug: 'ridgefield', name: 'Ridgefield', state: 'NJ', county: 'Bergen County', parent: 'bergen-county' }, L.allLocationLandings, '2027-01-01');
  const inserted = Gen.insertEntry(data, plan.entrySource);
  assert.ok(inserted.includes('slug: "ridgefield"'));
  assert.ok(inserted.indexOf('slug: "ridgefield"') < inserted.indexOf('// gen-page: new entries go above this line'));
  const published = Gen.markPublished(inserted, 'ridgefield', '2027-01-08');
  assert.match(published, /status: "published",\n\s+published: "2027-01-08"/);
  assert.throws(() => Gen.markPublished(published, 'ridgefield', '2027-01-08'), /not a draft/);
  assert.throws(() => Gen.insertEntry('no marker', plan.entrySource), /Marker/);

  const tpmo = readFileSync('lib/tpmo.ts', 'utf8');
  const bergen = Gen.addTpmoRoutes(tpmo, '/medicare-ridgefield', 'bergen-nj', true);
  assert.ok(bergen.includes("  '/medicare-ridgefield', // gen-page\n"));
  assert.ok(!bergen.includes("'/medicare-ridgefield': ["), 'a Bergen town is not in ROUTE_TPMO_AREAS');
  const hud = Gen.addTpmoRoutes(tpmo, '/medicare-secaucus', 'hudson-nj', false);
  assert.ok(hud.includes("  '/medicare-secaucus': ['hudson-nj'], // gen-page\n"));
  const passaic = Gen.addTpmoRoutes(tpmo, '/medicare-clifton', null, false);
  assert.ok(passaic.includes("  '/medicare-clifton': [], // gen-page\n"), 'no count of its own → Bergen figures, scoped');
  assert.equal(Gen.addTpmoRoutes(bergen, '/medicare-ridgefield', 'bergen-nj', true), bergen, 'idempotent');
});

test('the generated-pages file ships empty and the live site has no drafts', () => {
  assert.equal(L.allLocationLandings.length, L.locationLandings.length);
  assert.ok(L.locationLandings.every((l) => !l.generated || l.generated.status === 'published'));
});

test('sitemap and every /medicare-* location route go through the gate', () => {
  assert.match(readFileSync('app/sitemap.ts', 'utf8'), /isIndexableLocation\(location\.slug\)/);
  for (const l of L.locationLandings) {
    const src = readFileSync(`app/(marketing)/medicare-${l.slug}/page.tsx`, 'utf8');
    assert.match(src, /gatedLocationMetadata\(/, l.slug);
  }
  assert.match(readFileSync('lib/build-guard.ts', 'utf8'), /collectSeoGateFailures/);
});

console.log(`\n${passed} seo gate checks passed`);
