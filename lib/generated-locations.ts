/**
 * Local landing pages made with `npm run gen:page` (scripts/gen-page.ts).
 *
 * ── How a generated page goes live ────────────────────────────────────────
 *  1. `npm run gen:page -- …` adds a DRAFT entry here and its route file.
 *     A draft has no public page (404), no links, no sitemap entry.
 *  2. The copy is written by hand on a branch (Claude Code or Erekle): the
 *     page's own headings, paragraphs and questions, facts only from
 *     medicare.gov, cms.gov, ssa.gov, va.gov or a state/county .gov page,
 *     each local source in `localHelp` with the date it was read.
 *  3. Erekle supplies the three or more questions from real triage calls
 *     (de-identified) and sets `faqProvenance` and `reviewed`. Nobody else
 *     fills those two in.
 *  4. `generated.status` → 'published' with a `published` date. From then
 *     on the SEO gate (lib/seo-gate.ts) decides: pass = indexed and in the
 *     sitemap; fail = the page still works for a visitor, but it is noindex
 *     and left out of the sitemap until the finding is fixed.
 *  5. `npm run seo:gate` prints the report for the pull request. Merge is G6.
 *
 * Same editorial rules as lib/locations.ts: no carrier, plan, premium,
 * hospital, star rating or plan count; no internal notes in public copy.
 *
 * Only `import type` from ./locations here: lib/locations.ts imports this
 * file, so a value import would be circular.
 */
import type { LocationLanding } from './locations';

export const generatedLocationLandings: LocationLanding[] = [
  // gen-page: new entries go above this line
];
