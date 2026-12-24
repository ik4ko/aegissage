/**
 * Lead pipeline PR-05: the TPMO disclaimer and counts as data for the
 * database (`lp.app_config`), built from the ONE place they are entered.
 *
 * ── Direction of truth ────────────────────────────────────────────────────
 * Counts are entered only in `tpmoCountsByArea` in lib/site.ts (CLAUDE.md:
 * "They live in one config value"). Pages render the disclaimer from that
 * value on the server, so a database outage can never remove or blank the
 * disclaimer on a page.
 *
 * Database-side senders (auto-ack email in PR-06, the daily report in
 * PR-08, the creative linter L-09 in PR-11) read `lp.app_config` instead.
 * This module builds those two config values from lib/site.ts:
 *
 *   tpmo_counts          → buildTpmoCountsConfig()
 *   tpmo_disclaimer_text → buildTpmoDisclaimerConfig()
 *
 * and `lp.sync_tpmo_config()` writes them (daily cron, lib/lp/tpmo-sync.ts).
 * Nobody edits `lp.app_config` by hand: a recount is entered in lib/site.ts,
 * merged, and the database follows within a day.
 *
 * Pure module: no server-only import, so the node test scripts can load it.
 */
import {
  TPMO_AREAS,
  TPMO_FALLBACK_AREA,
  TPMO_FALLBACK_SCOPE,
  compliance,
  site,
  tpmoCountsByArea,
  type TpmoAreaKey,
} from '../site';
import type { ResolvedTpmoArea } from '../tpmo';

/** Bump when the standardized wording changes (new CMS rule). */
export const TPMO_DISCLAIMER_VERSION = 'cy2027-v1';

export const TPMO_VERIFIED_SOURCE =
  'https://www.ecfr.gov/current/title-42/chapter-IV/subchapter-B/part-422/subpart-V/section-422.2267 (e)(41), amended 91 FR 17583 Apr 6 2026, checked 2026-12-20';

/** Placeholders: {orgs} {products} {scope}. {scope} is "your area" unless the page is about another place. */
export const TPMO_COUNTED_EN =
  'We do not offer every plan available in your area. Currently we represent {orgs} organizations which offer {products} products in {scope}. Please contact Medicare.gov or 1-800-MEDICARE to get information on all of your options.';

/** Used only when no verified count exists at all (see components/marketing/tpmo-disclaimer.tsx). */
export const TPMO_GENERIC_EN =
  'We do not offer every plan available in your area. Any information we provide is limited to those plans we do offer in your area. Please contact Medicare.gov or 1-800-MEDICARE to get information on all of your options.';

/** Non-government statement that opens the disclaimer on every page. */
export const TPMO_PREFIX_EN = `${site.name} is not connected with or endorsed by the United States government or the federal Medicare program.`;

/** TTY line, kept as its own sentence after the standardized one. */
export const TPMO_SUFFIX_EN = `TTY users can call ${compliance.medicareTty}.`;

export type TpmoCountsConfig = Record<
  TpmoAreaKey,
  { orgs: number; products: number; count_date: string; source: string; recheck: string } | null
>;

export type TpmoDisclaimerConfig = {
  version: string;
  verified_source: string;
  source_of_truth: string;
  en_prefix: string;
  en_counted: string;
  en_generic: string;
  en_suffix: string;
  scope_default_en: string;
  fallback_area: TpmoAreaKey;
  fallback_scope_en: string;
  ka: null;
  ru: null;
  note: string;
};

/** The first October 1 strictly after the count date (the standing recount day). */
export function nextRecheck(countDate: string): string {
  const [y, m] = countDate.split('-').map(Number);
  return `${(m ?? 1) >= 10 ? y + 1 : y}-10-01`;
}

export function buildTpmoCountsConfig(): TpmoCountsConfig {
  const out = {} as TpmoCountsConfig;
  for (const key of Object.keys(TPMO_AREAS) as TpmoAreaKey[]) {
    const c = tpmoCountsByArea[key];
    out[key] = c
      ? {
          orgs: c.organizationCount,
          products: c.productCount,
          count_date: c.countDate,
          source: c.source,
          recheck: nextRecheck(c.countDate),
        }
      : null;
  }
  return out;
}

export function buildTpmoDisclaimerConfig(): TpmoDisclaimerConfig {
  return {
    version: TPMO_DISCLAIMER_VERSION,
    verified_source: TPMO_VERIFIED_SOURCE,
    source_of_truth: 'lib/site.ts tpmoCountsByArea (synced by lp.sync_tpmo_config; never edit app_config by hand)',
    en_prefix: TPMO_PREFIX_EN,
    en_counted: TPMO_COUNTED_EN,
    en_generic: TPMO_GENERIC_EN,
    en_suffix: TPMO_SUFFIX_EN,
    scope_default_en: 'your area',
    fallback_area: TPMO_FALLBACK_AREA,
    fallback_scope_en: TPMO_FALLBACK_SCOPE,
    ka: null,
    ru: null,
    note: 'ka/ru must be human-translated and approved (G1) before use; English always shown alongside.',
  };
}

/**
 * The disclaimer as plain text, exactly as <TpmoDisclaimer /> renders it for
 * the given resolved areas. scripts/test-tpmo-html.mjs compares every built
 * page against this, so if the component and this function ever disagree,
 * the check fails rather than the database quietly holding other wording.
 */
export function renderTpmoDisclaimerText(areas: ResolvedTpmoArea[]): string {
  let middle: string;
  if (areas.length === 0) {
    middle = TPMO_GENERIC_EN;
  } else {
    const first = areas[0];
    const same = areas.every(
      (a) => a.organizationCount === first.organizationCount && a.productCount === first.productCount,
    );
    const sentence = (a: ResolvedTpmoArea, scope: string) =>
      `Currently we represent ${a.organizationCount} organizations which offer ${a.productCount} products in ${scope}.`;
    const counts = same
      ? sentence(first, first.scope ?? 'your area')
      : areas.map((a) => `${a.label}: ${sentence(a, 'your area')}`).join(' ');
    middle = `We do not offer every plan available in your area. ${counts} Please contact Medicare.gov or 1-800-MEDICARE to get information on all of your options.`;
  }
  return `${TPMO_PREFIX_EN} ${middle} ${TPMO_SUFFIX_EN}`;
}
