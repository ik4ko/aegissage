/**
 * SEO page generator (lead machine PR-14, spec §8). Run on a branch.
 *
 * It writes STRUCTURE only. It never writes a heading, paragraph or question:
 * every page supplies its own copy (lib/locations.ts rule), facts come only
 * from official pages, and the FAQs come from Erekle's real calls. So a new
 * page starts as a draft with no public page (404), and the SEO gate
 * (lib/seo-gate.ts) says what is still missing.
 *
 * Make a draft:
 *   npm run gen:page -- --type town --slug ridgefield --name Ridgefield \
 *        --state NJ --county "Bergen County" --parent bergen-county
 *   npm run gen:page -- --type town-intent --intent turning-65 \
 *        --slug fort-lee-turning-65 --parent fort-lee
 *
 * Publish a finished draft (checks the gate first; refuses if not ready):
 *   npm run gen:page -- --publish ridgefield
 *
 * Options: --dry-run prints what would change and writes nothing.
 *
 * Refuses: a slug that exists, a state outside NJ/NY/PA (Dec 20 2026
 * geography decision), a parent that does not exist, an unknown intent.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  allLocationLandings,
  BERGEN_AGING,
  countyOf,
  HUDSON_AGING,
  SSA_LOCATOR,
  type LocalResource,
  type LocationLanding,
} from '../lib/locations';
import { draftGateReports } from '../lib/seo-gate-pages';
import type { TpmoAreaKey } from '../lib/site';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA = join(ROOT, 'lib/generated-locations.ts');
const TPMO = join(ROOT, 'lib/tpmo.ts');
const MARKER = '  // gen-page: new entries go above this line';

export const STATES = { NJ: 'New Jersey', NY: 'New York', PA: 'Pennsylvania' } as const;
type StateCode = keyof typeof STATES;

export const INTENTS = {
  'turning-65': 'Turning 65 in',
  'plan-ending': 'Plan ending in',
  'coverage-review': 'Medicare coverage review in',
} as const;
type Intent = keyof typeof INTENTS;

/** County → TPMO area key. A county with no key states the Bergen figures "in Bergen County, NJ". */
export const COUNTY_AREA: Record<string, TpmoAreaKey | null> = {
  'Bergen County': 'bergen-nj',
  'Hudson County': 'hudson-nj',
  'Kings County': 'kings-ny',
  'Queens County': 'queens-ny',
  'New York County': 'new-york-ny',
  'Bronx County': 'bronx-ny',
  'Richmond County': 'richmond-ny',
  'Philadelphia County': 'philadelphia-pa',
};

/** Three answer pages per page (the build requires exactly three), one of them an intent page. */
export function defaultRelatedAnswers(state: StateCode, intent?: Intent): [string, string, string] {
  if (intent === 'turning-65') {
    return [state === 'NJ' ? 'turning-65-new-jersey' : 'leaving-employer-coverage-after-65', 'medicare-while-still-working', 'medicare-enrollment-periods-explained'];
  }
  if (intent === 'plan-ending') {
    return ['medicare-advantage-plan-ending-non-renewal-letter', 'how-to-switch-medicare-plans', 'how-to-check-if-a-doctor-is-in-a-medicare-plan'];
  }
  if (intent === 'coverage-review') {
    return ['medicare-enrollment-periods-explained', 'how-to-check-if-a-doctor-is-in-a-medicare-plan', 'what-to-bring-to-a-medicare-appointment'];
  }
  if (state === 'NJ') return ['turning-65-new-jersey', 'medigap-new-jersey', 'extra-help-medicare-savings-programs-new-jersey'];
  if (state === 'NY') return ['medicare-help-new-york-city', 'medigap-underwriting-new-jersey-new-york', 'leaving-employer-coverage-after-65'];
  return ['medicare-help-philadelphia', 'moving-between-new-jersey-new-york-pennsylvania', 'leaving-employer-coverage-after-65'];
}

function countyOffice(county: string | undefined): LocalResource[] {
  if (county === 'Bergen County') return [BERGEN_AGING];
  if (county === 'Hudson County') return [HUDSON_AGING];
  return [];
}

/** Today in New York (the business's day), YYYY-MM-DD. */
export function todayNY(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(now);
}

type Args = Record<string, string | true>;
function parseArgs(argv: string[]): Args {
  const out: Args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      out[key] = next;
      i += 1;
    } else out[key] = true;
  }
  return out;
}

const str = (v: string | true | undefined) => (typeof v === 'string' ? v.trim() : '');
const lit = (v: unknown) => JSON.stringify(v, null, 2).replace(/^(\s*)"([A-Za-z_][A-Za-z0-9_]*)":/gm, '$1$2:');
const indent = (text: string, pad: string) => text.split('\n').map((l) => (l ? pad + l : l)).join('\n');

export type DraftPlan = { entry: LocationLanding; routeFile: string; routeSource: string; entrySource: string };

export function planDraft(args: Args, existing: readonly LocationLanding[] = allLocationLandings, today = todayNY()): DraftPlan {
  const type = str(args.type);
  const slug = str(args.slug);
  if (type !== 'town' && type !== 'town-intent') throw new Error('--type must be "town" or "town-intent".');
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) throw new Error('--slug must be lowercase words joined by hyphens, e.g. ridgefield.');
  if (existing.some((l) => l.slug === slug)) throw new Error(`A page with slug "${slug}" already exists.`);
  if (existsSync(join(ROOT, `app/(marketing)/medicare-${slug}`))) throw new Error(`app/(marketing)/medicare-${slug} already exists.`);

  const parentSlug = str(args.parent);
  const parent = existing.find((l) => l.slug === parentSlug);
  if (!parent) throw new Error(`--parent "${parentSlug}" is not an existing page slug.`);

  let entry: LocationLanding;
  if (type === 'town') {
    const name = str(args.name);
    const code = str(args.state).toUpperCase() as StateCode;
    const county = str(args.county);
    if (!name) throw new Error('--name is required (the town as people write it).');
    if (!(code in STATES)) throw new Error('--state must be NJ, NY or PA (geography decision, Dec 20 2026).');
    if (!/ County$/.test(county)) throw new Error('--county is required, e.g. "Bergen County".');
    if (parent.inState !== STATES[code]) throw new Error(`Parent ${parent.slug} is in ${parent.inState}, not ${STATES[code]}.`);
    const parentIsCounty = parent.kind === 'county' && parent.name === county;
    entry = {
      slug,
      name,
      shortName: name,
      region: `${name}, ${code}`,
      kind: 'city',
      parentSlug,
      ...(parentIsCounty ? {} : { county }),
      inState: STATES[code],
      headline: '',
      intro: '',
      metaDescription: '',
      sections: [],
      questions: [],
      context: { Location: name },
      localHelp: [...countyOffice(county), SSA_LOCATOR],
      relatedAnswers: defaultRelatedAnswers(code),
      generated: { created: today, status: 'draft' },
    };
  } else {
    const intent = str(args.intent) as Intent;
    if (!(intent in INTENTS)) throw new Error(`--intent must be one of ${Object.keys(INTENTS).join(', ')}.`);
    if (!parent.localHelp || parent.intent) throw new Error('--parent must be a town page for a town-intent page.');
    const code = (Object.entries(STATES).find(([, v]) => v === parent.inState)?.[0] ?? 'NJ') as StateCode;
    entry = {
      slug,
      name: parent.name,
      shortName: parent.shortName,
      region: parent.region,
      kind: 'city',
      parentSlug,
      county: countyOf(parent),
      inState: parent.inState,
      linkLabel: `${INTENTS[intent]} ${parent.name}`,
      intent,
      headline: '',
      intro: '',
      metaDescription: '',
      sections: [],
      questions: [],
      context: { Location: parent.name },
      localHelp: [...(parent.localHelp ?? [])],
      relatedAnswers: defaultRelatedAnswers(code, intent),
      generated: { created: today, status: 'draft' },
    };
  }

  const answers = new Set(
    readdirSync(join(ROOT, 'content/answers')).map((f) => f.replace(/\.mdx$/, '')),
  );
  for (const a of entry.relatedAnswers ?? []) if (!answers.has(a)) throw new Error(`Default related answer "${a}" does not exist.`);

  const header = [
    `// ── ${entry.linkLabel ?? entry.region} (draft from gen-page, ${today}) ──`,
    '// To write (by hand, on this branch): headline, intro, metaDescription, the page',
    '// own sections (three or more as questions with answers), questions. Facts only',
    '// from medicare.gov, cms.gov, ssa.gov, va.gov or a state/county .gov page.',
    '// Add local help read on its official page (two or more state/county/city .gov).',
    '// Erekle only: faqProvenance (questions from real calls) and reviewed (his date).',
    '// Then: npm run gen:page -- --publish ' + slug,
  ].join('\n');
  const entrySource = indent(`${header}\n${lit(entry)},`, '  ') + '\n';
  const routeFile = `app/(marketing)/medicare-${slug}/page.tsx`;
  const routeSource = `import { notFound } from 'next/navigation';
import { LocationLandingPage } from '@/components/marketing/location-landing';
import { getLocationLanding } from '@/lib/locations';
import { gatedLocationMetadata } from '@/lib/seo-gate-pages';

// Made by scripts/gen-page.ts. A draft has no public page (404).
export const metadata = gatedLocationMetadata('${slug}');

export default function Medicare${slug.replace(/(^|-)([a-z0-9])/g, (_, __, c: string) => c.toUpperCase())}Page() {
  const location = getLocationLanding('${slug}');
  if (!location) notFound();
  return <LocationLandingPage location={location} />;
}
`;
  return { entry, routeFile, routeSource, entrySource };
}

/** Insert the draft entry above the marker. Pure: text in, text out. */
export function insertEntry(fileText: string, entrySource: string): string {
  if (!fileText.includes(MARKER)) throw new Error(`Marker not found in lib/generated-locations.ts: "${MARKER.trim()}".`);
  return fileText.replace(MARKER, `${entrySource}${MARKER}`);
}

/** Flip one draft to published in the data file. Pure. */
export function markPublished(fileText: string, slug: string, date: string): string {
  const at = fileText.indexOf(`slug: "${slug}"`);
  if (at < 0) throw new Error(`No generated entry with slug "${slug}".`);
  const rest = fileText.slice(at);
  const m = /status: "draft"/.exec(rest);
  const nextEntry = rest.indexOf('slug: "', 1);
  if (!m || (nextEntry > 0 && m.index > nextEntry)) throw new Error(`"${slug}" is not a draft.`);
  return fileText.slice(0, at) + rest.slice(0, m.index) + `status: "published",\n      published: "${date}"` + rest.slice(m.index + m[0].length);
}

/** Add the route to ZIP_ROUTES and, outside Bergen County, to ROUTE_TPMO_AREAS. Pure. */
export function addTpmoRoutes(tpmoText: string, path: string, areaKey: TpmoAreaKey | null, inBergen: boolean): string {
  const zipAnchor = 'const GENERATED_ZIP_ROUTES = [\n';
  if (!tpmoText.includes(zipAnchor)) throw new Error('GENERATED_ZIP_ROUTES not found in lib/tpmo.ts.');
  let out = tpmoText.includes(`  '${path}',`) ? tpmoText : tpmoText.replace(zipAnchor, `${zipAnchor}  '${path}', // gen-page\n`);
  if (!inBergen) {
    const areaAnchor = 'export const ROUTE_TPMO_AREAS: Readonly<Record<string, TpmoAreaKey[]>> = {\n';
    if (!out.includes(areaAnchor)) throw new Error('ROUTE_TPMO_AREAS not found in lib/tpmo.ts.');
    if (!out.includes(`  '${path}':`)) {
      out = out.replace(areaAnchor, `${areaAnchor}  '${path}': [${areaKey && areaKey !== 'bergen-nj' ? `'${areaKey}'` : ''}], // gen-page\n`);
    }
  }
  return out;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const dry = Boolean(args['dry-run']);

  if (args.publish) {
    const slug = str(args.publish);
    const draft = allLocationLandings.find((l) => l.slug === slug && l.generated?.status === 'draft');
    if (!draft) throw new Error(`No draft with slug "${slug}".`);
    const report = draftGateReports().flatMap((r) => r.pages).find((p) => p.slug === slug)!;
    const blocking = report.findings.filter((f) => f.rule !== 'S-03'); // S-03 is fixed by this step
    if (blocking.length > 0) {
      console.error(`Not ready to publish ${slug}:`);
      for (const f of blocking) console.error(`  ${f.rule}: ${f.message}`);
      process.exit(1);
    }
    const county = countyOf(draft);
    const date = todayNY();
    const data = markPublished(readFileSync(DATA, 'utf8'), slug, date);
    const tpmo = addTpmoRoutes(readFileSync(TPMO, 'utf8'), `/medicare-${slug}`, county ? COUNTY_AREA[county] ?? null : null, county === 'Bergen County');
    if (dry) {
      console.log(`Would publish ${slug} on ${date} and add its TPMO routes.`);
      return;
    }
    writeFileSync(DATA, data);
    writeFileSync(TPMO, tpmo);
    console.log(`Published ${slug} (${date}). Now: npm run typecheck && npm run lint && npm run build && npm run seo:gate, then open the PR (G6).`);
    return;
  }

  const plan = planDraft(args);
  if (dry) {
    console.log(`Would write ${plan.routeFile} and add to lib/generated-locations.ts:\n\n${plan.entrySource}`);
    return;
  }
  writeFileSync(DATA, insertEntry(readFileSync(DATA, 'utf8'), plan.entrySource));
  mkdirSync(join(ROOT, dirname(plan.routeFile)), { recursive: true });
  writeFileSync(join(ROOT, plan.routeFile), plan.routeSource);
  console.log(`Draft ${plan.entry.slug} written (no public page yet). Write the copy, then: npm run seo:gate`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    main();
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}
