import Link from 'next/link';
import { ArrowRight, Phone } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ContactActions } from './contact-actions';
import { AdvisorAvatar } from './trust-bar';
import { licensedStates } from '@/lib/states';
import { advisor, compliance, contactHrefs, site } from '@/lib/site';

/**
 * The homepage hook. Built around the person, not a funnel: a claim someone
 * would actually say out loud, then the two fastest ways to reach him, with
 * the contact details sitting directly under the buttons.
 *
 * ── Why the headline column does not animate ──────────────────────────────
 * This block used `animate-fade-up`, which starts at `opacity: 0` and fills
 * backwards. An element that is transparent is not a valid Largest
 * Contentful Paint candidate, so the biggest above-the-fold text was excluded
 * from LCP until the animation had run. Measured mobile LCP was ~3.0s with
 * the animation and no network request finishing after 1.5s — the delay was
 * entirely paint-side.
 *
 * The card below the headline still animates: it is lower in the column, it
 * is not the LCP candidate, and the movement there costs nothing.
 */
export function Hero() {
  return (
    <section className="relative overflow-hidden bg-cream">
      {/* Soft radial wash — decorative only, never carries meaning. */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 -top-40 h-[36rem] bg-[radial-gradient(60%_60%_at_50%_0%,rgba(18,62,99,0.10),transparent_70%)]"
      />

      {/*
        pt-6 on phones (was 56px): the empty band between the header and the
        eyebrow pushed the headline down the first screen at 375px.
      */}
      <div className="container relative pb-14 pt-6 sm:py-20 lg:py-24">
        <div className="grid items-center gap-12 lg:grid-cols-[1.15fr_0.85fr] lg:gap-16">
          <div>
            {/*
              Never wraps. Under 375px the short "Medicare broker" version shows;
              from 375px up the full text (Erekle, Nov 17 2026). Measured at 375px: the
              column is 335px; this text at 18px, weight 500, -0.02em is 330px.
              Capitals and wide tracking only from `sm` up, where it fits. The
              non-breaking space keeps "·" from ever starting a line. The
              licensed-state count lives in the paragraph below.
            */}
            <p className="text-sm font-medium tracking-[-0.02em] text-ember-deep sm:font-semibold sm:uppercase sm:tracking-[0.14em]">
              <span className="min-[375px]:hidden">Medicare broker{'\u00a0'}· Edgewater, NJ</span>
              <span className="hidden min-[375px]:inline">
                Independent Medicare broker{'\u00a0'}· Edgewater, NJ
              </span>
            </p>

            <h1 className="mt-5 font-display text-4xl font-bold tracking-[-0.03em] text-ink sm:text-5xl lg:text-6xl">
              {/*
                The names people and assistants search for, inside the H1.
                "Aegis Sage" alone collides with an unrelated company.
              */}
              <span className="mb-3 block font-sans text-lg font-semibold tracking-normal text-ink-soft sm:text-xl">
                {/* Non-breaking space before "·": a wrap never starts a line with it. */}
                {`${site.searchName}\u00a0· ${advisor.name}`}
              </span>
              Medicare is not complicated.
              <span className="block text-navy">It is just badly explained.</span>
            </h1>

            {/*
              Trust line on the first screen at 375px. Says "No cost", never "free" (CLAUDE.md, Erekle Nov 2026). Was: "Free" described the
              broker's help, not a plan benefit (CLAUDE.md). The Georgian and
              Russian words carry their own lang so screen readers switch voice.
            */}
            <p className="mt-4 text-lg font-semibold text-ink">
              No cost to you{'\u00a0'}· English,{' '}
              <span lang="ka">ქართული</span>, <span lang="ru">Русский</span>
            </p>

            {/*
              Local focus and the wider licence are two different facts. The
              eyebrow names the home town; this sentence carries the
              licensed-state count.
            */}
            {/*
              Kept to roughly five seconds of skimming. The longer version of
              who he is and where he works lives on /about, which this page
              links to twice.
            */}
            <p className="mt-4 max-w-xl text-lg text-ink-soft sm:text-xl">
              I am {advisor.firstName}, a licensed independent insurance broker in Edgewater,
              New Jersey. I help you compare Medicare Advantage, Medicare Supplement and drug
              plans one on one, checked against your own doctors, prescriptions and
              deadlines, in plain English and without pressure. Licensed in{' '}
              {licensedStates.length} states.
            </p>

            {/*
              The filled primary is the self-serve tool, not the phone. Most
              visitors are not ready to talk on the first visit, and asking
              them to call before they know their own deadline is the step
              that loses them. Calling is one tap away either way.
            */}
            <div className="mt-9 flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center">
              <Button asChild size="xl">
                <Link href="/tools/eligibility-check">
                  Check your enrollment window
                  <ArrowRight className="h-5 w-5" aria-hidden="true" />
                </Link>
              </Button>
              <Button asChild size="xl" variant="outline">
                <a href={contactHrefs.tel}>
                  <Phone className="h-5 w-5" aria-hidden="true" />
                  Call {advisor.firstName}
                </a>
              </Button>
            </div>

            <p className="mt-4 text-base text-ink-faint">
              Or call {advisor.phone} directly — no menus, no queue.
            </p>

            {/*
              Required CMS disclosure for published agent phone numbers. Sits
              with the phone CTA rather than in the disclaimer block at the
              foot of the page, because the point is that someone sees it
              before they dial, not after. Verbatim — see lib/site.ts.
            */}
            <p className="mt-2 text-sm text-ink-faint">{compliance.licensedAgentNotice}</p>
          </div>

          <HeroCard />
        </div>
      </div>
    </section>
  );
}

/*
  ── Why this card no longer animates ────────────────────────────────────────
  It used `animate-fade-up`, justified in the note above on the grounds that
  the card "is not the LCP candidate, and the movement there costs nothing".
  That stopped being true once the card led with a real portrait: fade-up
  starts at opacity 0, and a transparent element is not a valid Largest
  Contentful Paint candidate — the same defect that was fixed on the <h1>.

  On a phone the card stacks directly under the headline and the portrait is
  the biggest image above the fold, so it is a genuine LCP contender. Leaving
  the animation on would have re-introduced the exact bug the file already
  documents, and it also meant the face visibly popped in after hydration.
*/
function HeroCard() {
  return (
    <aside className="rounded-3xl border border-line bg-paper p-7 shadow-lift sm:p-8 lg:mt-0">
      {/*
        The portrait leads the card rather than sitting inline beside the
        name. At 72px it read as a UI avatar; the whole pitch of this site is
        that you reach a specific person rather than a call centre, so the
        face is worth real space. Stacked rather than side-by-side because a
        144px circle beside text squeezes the name into a narrow column.
      */}
      <div className="flex flex-col items-start gap-4">
        <AdvisorAvatar
          size={160}
          responsive
          className="h-32 w-32 ring-4 sm:h-40 sm:w-40"
          priority
        />
        <div>
          <p className="font-display text-2xl font-semibold text-ink">{advisor.name}</p>
          <p className="text-base text-ink-faint">
            {advisor.credential}
          </p>
        </div>
      </div>

      <hr className="my-6 border-line" />

      <p className="font-display text-lg font-semibold text-ink">What I actually do</p>
      <ul className="mt-4 space-y-3.5 text-base text-ink-soft">
        {[
          'Tell you which enrollment deadline applies to you, and what happens if you miss it.',
          'Check your doctors and your prescriptions against what is available in your county.',
          'Explain the trade-offs of each route honestly, including the ones I earn nothing from.',
          'Still be here next year, when something changes and you need to look at it again.',
        ].map((item) => (
          <li key={item} className="flex gap-3">
            <span
              aria-hidden="true"
              className="mt-2.5 h-1.5 w-1.5 shrink-0 rounded-full bg-ember"
            />
            {item}
          </li>
        ))}
      </ul>

      {/*
        Says how he is actually paid. "No fee to you" on its own reads as "I
        have no financial stake in this", which is not true of any independent
        agent — carriers pay a commission on enrollment. Naming that is what
        makes the "no fee" part credible instead of evasive.
      */}
      <p className="mt-6 rounded-xl bg-navy-soft p-4 text-sm leading-relaxed text-navy-deep">
        You never pay me a fee, and you are never obligated to enroll in anything. If you do
        enroll, the insurance company pays the commission, not you. Ask me about it directly
        — it is a fair question and I will answer it.
      </p>

      <Button asChild variant="navy" size="block" className="mt-6">
        <Link href="/about">More about Erekle</Link>
      </Button>
    </aside>
  );
}
