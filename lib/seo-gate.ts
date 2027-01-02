/**
 * SEO page gate (lead machine PR-14, spec §8).
 *
 * Pure module: no Next.js or server-only imports, so node test scripts and
 * scripts/seo-gate.ts can run it. lib/seo-gate-pages.ts turns the site's
 * location pages into `GatePage`s and applies the result (noindex + left
 * out of the sitemap).
 *
 * ── Two modes ─────────────────────────────────────────────────────────────
 *  enforce  Pages made with scripts/gen-page.ts. A failed rule makes the page
 *           noindex and removes it from the sitemap, automatically.
 *  report   The hand-written pages that were live before PR-14. They are
 *           checked and reported, never de-indexed by this gate: turning a
 *           live, indexed page off is Erekle's decision, not a build's.
 *
 * ── Rules ─────────────────────────────────────────────────────────────────
 *  S-01 review     Reviewed by Erekle (byline + NPN shown), date not in the
 *                  future and under 12 months old.
 *  S-02 local .gov ≥ 2 local-help sources on a state, county or city
 *                  government site, each read within 12 months.
 *  S-03 TPMO       The disclaimer resolves to real counts for this page's
 *                  area, or to the Bergen figures scoped "in Bergen County,
 *                  NJ". Never unscoped Bergen numbers outside Bergen.
 *  S-04 FAQs       ≥ 3 visible questions with answers (these are the FAQPage
 *                  schema). Enforced pages: from real triage calls, written
 *                  by Erekle (faqProvenance).
 *  S-05 unique     ≥ 40% of the page's 5-word shingles are its own: 1 − the
 *                  highest Jaccard similarity with any other page ≥ 0.40.
 *                  House threshold, not a Google number (spec ASSUMPTION).
 *  S-06 links      Has a live parent (no orphans); a town page links to ≥ 2
 *                  towns in its county and to an intent page.
 *  S-07 copy lint  The creative linter's page rules (lib/lint.ts): "free"
 *                  next to a plan word, superlatives, carrier names, a
 *                  government implication, another phone number, review
 *                  incentives, health-data fields, SHIP.
 *  S-08 unfinished No TODO / TBD / placeholder text and no empty section.
 *  S-09 weekly cap ≤ 5 new (enforced) pages published in any 7 days, and
 *                  none dated in the future.
 *  S-10 state mix  NJ + NY ≥ 80% of the indexed local pages. A new PA page
 *                  that would push NJ + NY under 80% is held back.
 */

export const SEO_GATE_VERSION = 'seo-gate-2027-01-01.1';

export const GATE_RULES = ['S-01', 'S-02', 'S-03', 'S-04', 'S-05', 'S-06', 'S-07', 'S-08', 'S-09', 'S-10'] as const;
export type GateRule = (typeof GATE_RULES)[number];

export const RULE_TITLE: Record<GateRule, string> = {
  'S-01': 'Reviewed by Erekle, with date',
  'S-02': 'Two local .gov sources',
  'S-03': 'TPMO disclaimer resolves',
  'S-04': 'Three FAQs from real calls',
  'S-05': 'At least 40% unique',
  'S-06': 'Internal links, no orphan',
  'S-07': 'Compliance wording',
  'S-08': 'No unfinished text',
  'S-09': 'At most 5 new pages a week',
  'S-10': 'NJ + NY at least 80%',
};

export const MIN_UNIQUE = 0.4;
export const SHINGLE = 5;
export const MIN_LOCAL_GOV = 2;
export const MIN_FAQS = 3;
export const WEEKLY_CAP = 5;
export const MIN_NJ_NY_SHARE = 0.8;
export const MAX_AGE_DAYS = 365;

export type GateState = 'NJ' | 'NY' | 'PA' | 'other';

export type GateSource = { name: string; url: string; checked: string };

export type GatePage = {
  path: string;
  slug: string;
  mode: 'enforce' | 'report';
  state: GateState;
  /** 'town' = a town or town x intent page (has local help). */
  level: 'hub' | 'town';
  /** Town x intent page: links up to its town, not across to other towns. */
  isIntent: boolean;
  /** The page's own words (no shared shell). */
  body: string;
  /** Copy to lint: headline, intro, sections, questions (not the local-help list). */
  copy: string;
  reviewed?: string;
  faqCount: number;
  faqFromCalls: boolean;
  sources: GateSource[];
  /** Adapter's TPMO check: null = fine, else the reason. */
  tpmoProblem: string | null;
  parent: { slug: string; live: boolean } | null;
  sameCountyTownLinks: number;
  linksToIntent: boolean;
  /** Fail findings from the creative linter (already filtered to page rules). */
  lintFails: { rule: string; message: string }[];
  /** Required page fields left empty (headline, intro, metaDescription, a section). */
  emptyFields: string[];
  /** Enforced pages only. */
  published?: string;
};

export type GateFinding = { rule: GateRule; message: string };

export type GatePageResult = {
  path: string;
  slug: string;
  mode: 'enforce' | 'report';
  state: GateState;
  pass: boolean;
  /** False only for an enforced page that failed. */
  indexable: boolean;
  findings: GateFinding[];
  metrics: {
    unique: number;
    closest: string | null;
    localGov: number;
    faqs: number;
  };
};

export type GateReport = {
  version: string;
  ranAt: string;
  pages: GatePageResult[];
  njNyShare: number;
  /** Enforced pages that fail: noindex + out of the sitemap. */
  held: string[];
};

// ── helpers ────────────────────────────────────────────────────────────────

const DAY = 86_400_000;

function parseDay(iso: string | undefined): Date | null {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const d = new Date(`${iso}T12:00:00Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Federal sites are official but not local (spec: "≥ 2 local .gov facts"). */
const FEDERAL = /(^|\.)(medicare|cms|ssa|va|hhs|irs|usa|medicaid|healthcare|acl|cdc|nih)\.gov$/i;

/** A state, county or city government host: *.gov that is not federal, or NJ/NY/PA *.us. */
export function isLocalGov(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (host.endsWith('.gov')) return !FEDERAL.test(host);
  return /\.(nj|ny|pa)\.us$/.test(host);
}

export function shingles(text: string, n = SHINGLE): Set<string> {
  const words = text
    .toLowerCase()
    .replace(/[’']/g, '')
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const out = new Set<string>();
  for (let i = 0; i + n <= words.length; i += 1) out.add(words.slice(i, i + n).join(' '));
  return out;
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let shared = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const s of small) if (large.has(s)) shared += 1;
  return shared / (a.size + b.size - shared);
}

const PLACEHOLDER =
  /\b(TODO|TBD|FIXME|lorem ipsum|placeholder|verification needed|before launch)\b|\[(?:write|fill|add|insert)[^\]]*\]|\{\{[^}]*\}\}/i;

export function findPlaceholder(text: string): string | null {
  const m = PLACEHOLDER.exec(text);
  return m ? m[0] : null;
}

// ── the gate ───────────────────────────────────────────────────────────────

export function runSeoGate(pages: GatePage[], now: Date = new Date()): GateReport {
  const sets = new Map(pages.map((p) => [p.path, shingles(p.body)]));
  const results = new Map<string, GatePageResult>();

  for (const page of pages) {
    const findings: GateFinding[] = [];
    const add = (rule: GateRule, message: string) => findings.push({ rule, message });

    // S-01
    const reviewed = parseDay(page.reviewed);
    if (!reviewed) add('S-01', 'No review date. Erekle reads the page and sets `reviewed` (YYYY-MM-DD); the byline with his NPN shows only then.');
    else if (reviewed.getTime() > now.getTime() + DAY) add('S-01', `Review date ${page.reviewed} is in the future.`);
    else if (now.getTime() - reviewed.getTime() > MAX_AGE_DAYS * DAY) add('S-01', `Last reviewed ${page.reviewed}, over 12 months ago. Re-read and re-date it.`);

    // S-02
    const localGov = page.sources.filter((s) => {
      const d = parseDay(s.checked);
      return isLocalGov(s.url) && d !== null && now.getTime() - d.getTime() <= MAX_AGE_DAYS * DAY;
    });
    if (page.level === 'town' && localGov.length < MIN_LOCAL_GOV) {
      add('S-02', `${localGov.length} local .gov source(s) read within 12 months; needs ${MIN_LOCAL_GOV} (state, county or city government pages, not medicare.gov or ssa.gov).`);
    }

    // S-03
    if (page.tpmoProblem) add('S-03', page.tpmoProblem);

    // S-04
    if (page.faqCount < MIN_FAQS) add('S-04', `${page.faqCount} visible question(s) with an answer; needs ${MIN_FAQS}.`);
    if (page.mode === 'enforce' && !page.faqFromCalls) {
      add('S-04', 'Questions not marked as from real triage calls (faqProvenance, set by Erekle).');
    }

    // S-05
    const mine = sets.get(page.path)!;
    let closest: string | null = null;
    let worst = 0;
    for (const other of pages) {
      if (other.path === page.path) continue;
      const j = jaccard(mine, sets.get(other.path)!);
      if (j > worst) {
        worst = j;
        closest = other.path;
      }
    }
    const unique = mine.size === 0 ? 0 : 1 - worst;
    if (unique < MIN_UNIQUE) {
      add('S-05', mine.size === 0
        ? 'The page has no body text yet.'
        : `Only ${(unique * 100).toFixed(0)}% unique; closest is ${closest} (${(worst * 100).toFixed(0)}% shared). Needs ${MIN_UNIQUE * 100}%.`);
    }

    // S-06
    if (!page.parent) {
      if (page.mode === 'enforce') add('S-06', 'No parent page, so nothing links to it (orphan). Set parentSlug to its county or town.');
    } else if (!page.parent.live) {
      add('S-06', `Parent "${page.parent.slug}" has no public page, so nothing links here (orphan).`);
    }
    if (page.level === 'town' && !page.isIntent) {
      if (page.sameCountyTownLinks < 2) add('S-06', `Links to ${page.sameCountyTownLinks} other town(s) in its county; needs 2.`);
      if (!page.linksToIntent) add('S-06', 'No link to an intent page (turning 65, plan ending, coverage review): add one to relatedAnswers or a section link.');
    }

    // S-07
    for (const f of page.lintFails) add('S-07', `${f.rule}: ${f.message}`);

    // S-08
    const hole = findPlaceholder(page.body);
    if (hole) add('S-08', `Unfinished text: "${hole}".`);
    if (page.body.trim().length === 0) add('S-08', 'No copy written yet.');
    else if (page.emptyFields.length > 0) add('S-08', `Empty: ${page.emptyFields.join(', ')}.`);

    results.set(page.path, {
      path: page.path,
      slug: page.slug,
      mode: page.mode,
      state: page.state,
      pass: false,
      indexable: true,
      findings,
      metrics: { unique, closest, localGov: localGov.length, faqs: page.faqCount },
    });
  }

  // S-09 and S-10 depend on the other pages, in publish order.
  const enforced = pages
    .filter((p) => p.mode === 'enforce')
    .sort((a, b) => (a.published ?? '9999').localeCompare(b.published ?? '9999') || a.slug.localeCompare(b.slug));

  const counted: Date[] = [];
  for (const page of enforced) {
    const r = results.get(page.path)!;
    const d = parseDay(page.published);
    if (!d) {
      r.findings.push({ rule: 'S-09', message: 'No `generated.published` date (YYYY-MM-DD).' });
      continue;
    }
    if (d.getTime() > now.getTime() + DAY) {
      r.findings.push({ rule: 'S-09', message: `Published date ${page.published} is in the future; it goes live that day.` });
      continue;
    }
    if (r.findings.length > 0) continue; // a failing page does not use up the week
    const inWindow = counted.filter((c) => Math.abs(c.getTime() - d.getTime()) < 7 * DAY).length;
    if (inWindow >= WEEKLY_CAP) {
      r.findings.push({ rule: 'S-09', message: `Already ${WEEKLY_CAP} new pages within 7 days of ${page.published}. Move its published date a week on.` });
      continue;
    }
    counted.push(d);
  }

  // Indexed set before the enforced pages: every report-mode page.
  const indexed: GateState[] = pages.filter((p) => p.mode === 'report').map((p) => p.state);
  const share = (states: GateState[]) =>
    states.length === 0 ? 1 : states.filter((s) => s === 'NJ' || s === 'NY').length / states.length;

  for (const page of enforced) {
    const r = results.get(page.path)!;
    if (r.findings.length > 0) continue;
    const next = [...indexed, page.state];
    if (page.state !== 'NJ' && page.state !== 'NY' && share(next) < MIN_NJ_NY_SHARE) {
      r.findings.push({
        rule: 'S-10',
        message: `Adding this ${page.state} page would make NJ + NY ${(share(next) * 100).toFixed(0)}% of indexed local pages (needs ${MIN_NJ_NY_SHARE * 100}%). Publish NJ or NY pages first.`,
      });
      continue;
    }
    indexed.push(page.state);
  }

  const out = pages.map((p) => {
    const r = results.get(p.path)!;
    r.pass = r.findings.length === 0;
    r.indexable = r.mode === 'report' || r.pass;
    return r;
  });

  return {
    version: SEO_GATE_VERSION,
    ranAt: now.toISOString(),
    pages: out,
    njNyShare: share(indexed),
    held: out.filter((r) => !r.indexable).map((r) => r.path),
  };
}

/** Plain-text report for the PR body and `npm run seo:gate`. */
export function formatGateReport(report: GateReport): string {
  const lines: string[] = [
    `SEO gate ${report.version} · ${report.pages.length} local pages · NJ + NY ${(report.njNyShare * 100).toFixed(0)}% of indexed`,
    '',
  ];
  const sorted = [...report.pages].sort((a, b) => (a.mode === b.mode ? a.path.localeCompare(b.path) : a.mode === 'enforce' ? -1 : 1));
  for (const r of sorted) {
    const mark = r.pass ? 'PASS' : r.mode === 'enforce' ? 'HELD' : 'WARN';
    lines.push(
      `${mark}  ${r.path}  [${r.mode}, ${r.state}]  unique ${(r.metrics.unique * 100).toFixed(0)}% · local .gov ${r.metrics.localGov} · FAQs ${r.metrics.faqs}`,
    );
    for (const f of r.findings) lines.push(`        ${f.rule} ${RULE_TITLE[f.rule]}: ${f.message}`);
  }
  lines.push(
    '',
    'HELD = generated page that fails: noindex, not in the sitemap.',
    'WARN = page live before PR-14: reported only, stays indexed.',
  );
  return lines.join('\n');
}
