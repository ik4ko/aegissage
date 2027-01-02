/**
 * Applies the SEO page gate (lib/seo-gate.ts) to the site's local pages.
 *
 *  - `gatedLocationMetadata(slug)`: every /medicare-* route's metadata. A
 *    generated page that fails the gate gets `robots: noindex, follow`.
 *  - `isIndexableLocation(slug)`: app/sitemap.ts leaves failing pages out.
 *  - `seoGateReport()`: the report for the build warning and `npm run seo:gate`.
 *  - `collectSeoGateFailures()`: build-guard section. Only two things stop
 *    the build, because a noindex page is still a public page: compliance
 *    wording (S-07) and unfinished text (S-08) on a published generated page.
 *
 * No Next.js runtime imports, so node test scripts can load it.
 */
import type { Metadata } from 'next';
import type { GuardSection } from './build-guard';
import { checklistFor, lintCreative } from './lint';
import {
  allLocationLandings,
  countyOf,
  locationLandings,
  locationMetadata,
  type LocationLanding,
} from './locations';
import {
  formatGateReport,
  runSeoGate,
  type GatePage,
  type GateReport,
  type GateState,
} from './seo-gate';
import { advisor, TPMO_FALLBACK_AREA, TPMO_FALLBACK_SCOPE } from './site';
import { collectsZip, ROUTE_TPMO_AREAS, tpmoAreasFor, usesFallbackScope } from './tpmo';

/** Lint rules that apply to a web page (spec §7). See the note in pageLintFails. */
export const PAGE_LINT_RULES = ['L-01', 'L-02', 'L-05', 'L-08', 'L-10', 'L-11', 'L-12', 'L-13'] as const;

/** Intent pages a town page should point to (spec §8 internal links). */
export const INTENT_PATHS = [
  '/turning-65-bergen-county',
  '/medicare-coverage-review',
  '/answers/turning-65-new-jersey',
  '/answers/medicare-advantage-plan-ending-non-renewal-letter',
  '/answers/leaving-employer-coverage-after-65',
] as const;

const STATE_CODE: Record<string, GateState> = {
  'New Jersey': 'NJ',
  'New York': 'NY',
  Pennsylvania: 'PA',
};

export const pathOf = (location: LocationLanding) => `/medicare-${location.slug}`;

function copyOf(location: LocationLanding): string {
  return [
    location.headline,
    location.intro,
    ...location.sections.flatMap((s) => [s.heading, ...s.paragraphs]),
    ...location.questions,
  ].join('\n');
}

function bodyOf(location: LocationLanding): string {
  return [
    copyOf(location),
    ...(location.localHelp ?? []).flatMap((item) => [item.name, item.what]),
  ].join('\n');
}

/** Visible question + answer sections: the same rule as the FAQPage schema. */
export function faqCount(location: LocationLanding): number {
  return location.sections.filter(
    (s) => s.heading.trim().endsWith('?') && s.paragraphs.some((p) => p.trim().length > 0),
  ).length;
}

export function tpmoProblem(location: LocationLanding): string | null {
  const path = pathOf(location);
  if (!collectsZip(path)) {
    return `${path} is not in ZIP_ROUTES (lib/tpmo.ts), so its form would show the disclaimer without counts. Add it to GENERATED_ZIP_ROUTES.`;
  }
  const areas = tpmoAreasFor(path);
  if (areas.length === 0) return 'No TPMO counts resolve for this page.';
  const county = countyOf(location);
  if (!county) return null; // state and city hubs: counts resolved above
  if (county === 'Bergen County') {
    if (path in ROUTE_TPMO_AREAS) return 'A Bergen County page must use the Bergen count as its own (remove it from ROUTE_TPMO_AREAS).';
    return null;
  }
  if (!(path in ROUTE_TPMO_AREAS)) {
    return `Outside Bergen County (${county}): add ${path} to ROUTE_TPMO_AREAS in lib/tpmo.ts with its county's area key.`;
  }
  if (!usesFallbackScope(path)) return 'Outside Bergen County but would show Bergen numbers "in your area".';
  for (const area of areas) {
    if (area.key === TPMO_FALLBACK_AREA && area.scope !== TPMO_FALLBACK_SCOPE) {
      return 'Bergen numbers must say "in Bergen County, NJ" on this page.';
    }
  }
  return null;
}

const digits = (s: string) => s.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');

/**
 * Public government lines a page may print (L-10 is about Erekle's recorded
 * sales line, which is never published). Each one is already on the site
 * with its official source.
 */
const PUBLIC_GOV_LINES: ReadonlyArray<{ phone: string; source: string }> = [
  { phone: '1-800-633-4227', source: 'https://www.medicare.gov/talk-to-someone' }, // 1-800-MEDICARE
  { phone: '1-877-486-2048', source: 'https://www.medicare.gov/talk-to-someone' }, // its TTY
  { phone: '1-800-792-9745', source: 'https://www.nj.gov/humanservices/doas/services/l-p/njsave/' }, // NJSave
];

function allowedPagePhones(): Set<string> {
  const set = new Set(PUBLIC_GOV_LINES.map((l) => digits(l.phone)));
  // County offices, libraries and other local help: each read on its official page.
  for (const l of allLocationLandings) for (const item of l.localHelp ?? []) if (item.phone) set.add(digits(item.phone));
  return set;
}

function pageExempt(rule: string, excerpt?: string): boolean {
  if (rule === 'L-10' && excerpt) return allowedPagePhones().has(digits(excerpt));
  // "Guaranteed issue" is the legal name of a Medigap right, not a promise.
  if (rule === 'L-02' && excerpt) return /guaranteed[- ]issue/i.test(excerpt);
  return false;
}

/**
 * The creative linter, limited to the rules that mean the same thing on a web
 * page. Left out on purpose: L-03 (dates are the enrollment calendar's job),
 * L-04 (pages cite sources in their local-help list and frontmatter, not
 * [src:] tags), L-06/L-07 (no benefit amounts exist on these pages; L-05
 * already fails any carrier), L-09 (the footer renders the disclaimer; S-03
 * checks it resolves), L-14 (explaining how switching works is education,
 * not a switch campaign), CHECKLIST (video only).
 */
export function pageLintFails(location: LocationLanding): { rule: string; message: string }[] {
  const result = lintCreative({
    assetType: 'page',
    language: 'en',
    carrierApproval: 'NONE',
    checklist: Object.fromEntries(checklistFor('page', 'en').map((k) => [k, true])),
    content: { copy: copyOf(location) },
  });
  const rules = new Set<string>(PAGE_LINT_RULES);
  return result.findings
    .filter((f) => f.severity === 'fail' && rules.has(f.rule))
    .filter((f) => !pageExempt(f.rule, f.excerpt))
    .map((f) => ({ rule: f.rule, message: f.excerpt ? `${f.message} ("${f.excerpt}")` : f.message }));
}

export function toGatePage(location: LocationLanding, live: readonly LocationLanding[]): GatePage {
  const path = pathOf(location);
  const county = countyOf(location);
  const parent = location.parentSlug
    ? { slug: location.parentSlug, live: live.some((l) => l.slug === location.parentSlug) }
    : null;
  const isTown = Boolean(location.localHelp);
  /*
    Same filter as the "Nearby areas I cover" block in
    components/marketing/location-landing.tsx, so the count is what a
    visitor actually sees. A town x intent page links up to its town
    instead, so the two-towns rule does not apply to it.
  */
  const sameCountyTownLinks = isTown
    ? live.filter(
        (l) =>
          l.slug !== location.slug &&
          l.parentSlug === location.parentSlug &&
          l.county === location.county &&
          Boolean(l.localHelp) &&
          !l.intent,
      ).length
    : 0;
  const linksToIntent =
    Boolean(location.intent) ||
    (location.relatedAnswers ?? []).some((slug) => (INTENT_PATHS as readonly string[]).includes(`/answers/${slug}`)) ||
    location.sections.some((s) => s.link && (INTENT_PATHS as readonly string[]).includes(s.link.href)) ||
    live.some((l) => l.parentSlug === location.slug && l.intent);

  return {
    path,
    slug: location.slug,
    mode: location.generated ? 'enforce' : 'report',
    state: STATE_CODE[location.inState] ?? 'other',
    level: isTown ? 'town' : 'hub',
    isIntent: Boolean(location.intent),
    body: bodyOf(location),
    copy: copyOf(location),
    reviewed: location.reviewed,
    faqCount: faqCount(location),
    faqFromCalls: location.faqProvenance?.source === 'triage-calls' && location.faqProvenance.writtenBy === advisor.name,
    sources: (location.localHelp ?? []).map((item) => ({ name: item.name, url: item.url, checked: item.checked })),
    tpmoProblem: tpmoProblem(location),
    parent,
    sameCountyTownLinks,
    linksToIntent,
    lintFails: pageLintFails(location),
    emptyFields: [
      ...(['headline', 'intro', 'metaDescription'] as const).filter((k) => location[k].trim() === ''),
      ...(location.sections.length === 0 ? ['sections'] : []),
      ...location.sections
        .filter((s) => s.heading.trim() === '' || s.paragraphs.every((p) => p.trim() === ''))
        .map((s) => `section "${s.heading || '(no heading)'}"`),
    ],
    published: location.generated?.published,
  };
}

let cached: GateReport | null = null;

/** The gate over every page that has a public route (drafts excluded). Cached per build. */
export function seoGateReport(now?: Date): GateReport {
  if (now) return runSeoGate(locationLandings.map((l) => toGatePage(l, locationLandings)), now);
  if (!cached) cached = runSeoGate(locationLandings.map((l) => toGatePage(l, locationLandings)));
  return cached;
}

/** Each draft checked as if it were published today, against the live pages. */
export function draftGateReports(now: Date = new Date()): GateReport[] {
  const drafts = allLocationLandings.filter((l) => l.generated?.status === 'draft');
  return drafts.map((draft) => {
    const asPublished: LocationLanding = {
      ...draft,
      generated: { ...draft.generated!, status: 'published', published: draft.generated!.published ?? now.toISOString().slice(0, 10) },
    };
    const live = [...locationLandings, asPublished];
    const report = runSeoGate(live.map((l) => toGatePage(l, live)), now);
    return { ...report, pages: report.pages.filter((p) => p.slug === draft.slug) };
  });
}

export function isIndexableLocation(slug: string): boolean {
  const r = seoGateReport().pages.find((p) => p.slug === slug);
  return r ? r.indexable : false;
}

/** Metadata for a /medicare-* route, with noindex when the gate holds the page back. */
export function gatedLocationMetadata(slug: string): Metadata {
  const base = locationMetadata(slug);
  if (!locationLandings.some((l) => l.slug === slug)) {
    return { robots: { index: false, follow: false } };
  }
  return isIndexableLocation(slug) ? base : { ...base, robots: { index: false, follow: true } };
}

/** Build guard: compliance wording or unfinished text on a published generated page. */
export function collectSeoGateFailures(): GuardSection | null {
  const bad = seoGateReport().pages.filter(
    (p) => p.mode === 'enforce' && p.findings.some((f) => f.rule === 'S-07' || f.rule === 'S-08'),
  );
  if (bad.length === 0) return null;
  const lines: string[] = [
    'A generated page is public (even when noindex) and has wording that may not be published:',
    '',
  ];
  for (const p of bad) {
    lines.push(`  ✗ ${p.path}`);
    for (const f of p.findings.filter((x) => x.rule === 'S-07' || x.rule === 'S-08')) lines.push(`      ${f.rule} ${f.message}`);
  }
  lines.push('', 'Fix the copy in lib/generated-locations.ts, or set generated.status back to "draft".');
  return { title: 'SEO page gate', count: bad.length, lines };
}

/** Build warning lines: which generated pages are held, and how many older pages would fail. */
export function seoGateWarnings(): string[] {
  const report = seoGateReport();
  const out: string[] = [];
  for (const path of report.held) out.push(`${path} is held back by the SEO gate (noindex, not in the sitemap). Run npm run seo:gate.`);
  const warn = report.pages.filter((p) => p.mode === 'report' && !p.pass).length;
  if (warn > 0) out.push(`${warn} page(s) from before PR-14 miss a gate rule (reported only, still indexed). Run npm run seo:gate.`);
  return out;
}

export { formatGateReport };
