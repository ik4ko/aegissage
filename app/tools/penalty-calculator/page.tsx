import type { Metadata } from 'next';
import { withShareCard } from '@/lib/page-metadata';
import { PenaltyCalculator } from '@/components/tools/penalty-calculator';
import { JsonLd } from '@/components/seo/json-ld';
import { Badge } from '@/components/ui/badge';
import { breadcrumbJsonLd } from '@/lib/seo';
import {
  COSTS_YEAR,
  PART_B_PENALTY_RATE_PER_YEAR,
  PART_B_STANDARD_PREMIUM,
  partBMonthlyPremium,
  partDPenaltyForFullMonths,
  roundToDime,
} from '@/lib/medicare-costs';

/*
  Worked examples, computed from the same constants as the calculator so the
  copy cannot go stale in a November update (it did once: it kept the 2026
  dollar figures under a 2027 label).
*/
const money = (n: number) => `$${n.toFixed(2)}`;
const EXAMPLE_D_14 = partDPenaltyForFullMonths(14);
const EXAMPLE_B_24_PENALTY = roundToDime(2 * PART_B_PENALTY_RATE_PER_YEAR * PART_B_STANDARD_PREMIUM);
const EXAMPLE_B_24_TOTAL = partBMonthlyPremium(EXAMPLE_B_24_PENALTY);
import { site } from '@/lib/site';

/*
  Search Console, Aug 27 to Nov 26 2026: 320 impressions, 0 clicks, position
  62.4; top queries 'medicare part b premium penalty calculator' (132) and
  'medicare penalty calculator' (65). The tool estimates both penalties.
*/
const TITLE = 'Medicare Part B and Part D penalty calculator';
// ~150 chars: Google truncates a search-result description around there.
const DESCRIPTION =
  'Estimate the Part B and Part D late enrollment penalties in plain dollars, using the current CMS figures. No signup, no email, nothing sent anywhere.';

export const metadata: Metadata = withShareCard(
  {
    title: TITLE,
    description: DESCRIPTION,
    alternates: { canonical: '/tools/penalty-calculator' },
    openGraph: {
      title: TITLE,
      description: DESCRIPTION,
      images: [
        {
          url: `/api/og?title=${encodeURIComponent('What would a late penalty actually cost?')}&kicker=${encodeURIComponent(`No cost · ${COSTS_YEAR} figures · No email`)}&subtitle=${encodeURIComponent('Part B and Part D, in plain dollars per month.')}`,
          width: 1200,
          height: 630,
          alt: TITLE,
        },
      ],
    },
  },
  { path: '/tools/penalty-calculator' },
);

export default function PenaltyCalculatorPage() {
  return (
    <>
      <JsonLd
        data={breadcrumbJsonLd([
          { name: 'Home', url: `${site.url}/` },
          { name: 'Penalty Calculator', url: `${site.url}/tools/penalty-calculator` },
        ])}
      />
      <div className="container py-12 sm:py-16">
        <div className="mx-auto max-w-2xl">
          <Badge tone="ember">No cost · {COSTS_YEAR} figures · about 3 minutes</Badge>
          <h1 className="mt-4 font-display text-3xl font-bold tracking-[-0.035em] text-ink sm:text-4xl">
            Find out what a late penalty would actually cost you.
          </h1>
          <p className="mt-4 text-lg leading-relaxed text-ink-soft">
            Medicare&rsquo;s late enrollment penalties are permanent, which is why they are
            worth understanding before a deadline rather than after one. Answer a few dates
            and you will see the real monthly figure — or, just as often, that you do not owe
            anything at all. Nothing is sent anywhere unless you decide to send it.
          </p>
          <p className="mt-4 rounded-xl border-2 border-ember/30 bg-ember-soft p-4 text-base font-semibold leading-relaxed text-ember-deep">
            This tool gives a plain-English estimate using the {COSTS_YEAR} CMS figures. It is
            not an official Medicare determination, bill, or decision about your penalty,
            eligibility, or enrollment. For your specific situation, contact Medicare or a
            licensed Medicare broker.
          </p>
          <p className="mt-4 text-sm leading-relaxed text-ink-soft">
            The estimate cannot conclusively determine whether a Special Enrollment Period,
            Medicare Savings Program, employer coverage, creditable drug coverage, or Extra
            Help applies. Extra Help generally means no Part D late-enrollment penalty, while
            IRMAA is a separate factor that may change what you pay.
          </p>
          <p className="mt-4 text-sm leading-relaxed text-ink-soft">
            {COSTS_YEAR} examples: 14 full Part D uncovered months estimates{' '}
            {money(EXAMPLE_D_14)} per month; 24 full Part B delayed months estimates a 20% penalty
            and a {money(EXAMPLE_B_24_TOTAL)} standard monthly premium including the penalty.
          </p>
          <p className="mt-4 text-sm leading-relaxed text-ink-soft">
            For Part D, the penalty trigger is generally 63 or more consecutive days without
            Part D or other creditable drug coverage; this calculator does not subtract those
            first 63 days from the full uncovered-month estimate.
          </p>
        </div>

        <div className="mt-12">
          <PenaltyCalculator />
        </div>
      </div>
    </>
  );
}
