import Link from 'next/link';
import type { Metadata } from 'next';
import {
  ArrowRight,
  Brain,
  Calculator,
  CalendarClock,
  CircleDollarSign,
  ClipboardList,
  Compass,
  MessageCircleQuestion,
  Pill,
} from 'lucide-react';
import { Hero } from '@/components/marketing/hero';
import { TrustBar } from '@/components/marketing/trust-bar';
import { CtaBand } from '@/components/marketing/cta-band';
import { ContactActions } from '@/components/marketing/contact-actions';
import { ArticleCard } from '@/components/marketing/article-card';
import { NewsCard } from '@/components/marketing/news-card';
import { SocialLinks } from '@/components/marketing/social-links';
import { Reveal, RevealGroup, RevealItem } from '@/components/motion/reveal';
import { CountUp } from '@/components/motion/count-up';
import { TriageFlow } from '@/components/tools/triage-flow';
import { DeadlineCapture } from '@/components/forms/deadline-capture';
import { Button } from '@/components/ui/button';
import { getArticles, getLatestNews } from '@/lib/content';
import { locationLandings } from '@/lib/locations';
import { licensedStates } from '@/lib/states';
import { advisor, site } from '@/lib/site';

const OG_IMAGE =
  `${site.url}/api/og?title=${encodeURIComponent(site.tagline)}` +
  `&kicker=${encodeURIComponent('Medicare, explained')}` +
  `&subtitle=${encodeURIComponent(`Independent guidance across ${site.serviceArea}.`)}`;

export const metadata: Metadata = {
  // Short forms for the search result; the full tagline and description are
  // kept below for Open Graph and Twitter, where the space exists.
  title: site.shortTitle,
  description: site.metaDescription,
  alternates: { canonical: '/' },
  openGraph: {
    type: 'website',
    title: `${site.name} — ${site.tagline}`,
    description: site.description,
    url: `${site.url}/`,
    images: [{ url: OG_IMAGE, width: 1200, height: 630, alt: site.name }],
  },
  twitter: {
    card: 'summary_large_image',
    title: `${site.name} — ${site.tagline}`,
    description: site.description,
    images: [OG_IMAGE],
  },
};

const TOOLS = [
  {
    href: '/medicare-checklist',
    icon: ClipboardList,
    kicker: 'No cost · Printable',
    title: 'The Medicare appointment checklist',
    body: 'Print it, fill it in at the kitchen table, bring it to any conversation. Doctors, prescriptions, ZIP code, deadlines, and the questions worth asking. No email required.',
  },
  {
    href: '/tools/eligibility-check',
    icon: CalendarClock,
    kicker: '2 minutes',
    title: 'Which enrollment window is yours?',
    body: 'Five questions, one per screen. Tells you which deadline applies to your situation and what it costs to miss it. No email required.',
  },
  {
    href: '/tools/medicare-iq',
    icon: Brain,
    kicker: 'New questions every visit',
    title: 'Test your Medicare IQ',
    body: 'A short trivia round with rotating question sets. You find out why after every answer. Most people score lower than they expect.',
  },
  {
    href: '/tools/plan-comparison',
    icon: Compass,
    kicker: 'Side by side',
    title: 'Original Medicare vs. Medicare Advantage',
    body: 'The structural differences laid out honestly — including the trade-off nobody explains until it is too late to change your mind.',
  },
  {
    href: '/tools/penalty-calculator',
    icon: Calculator,
    kicker: '3 minutes',
    title: 'What would a late penalty actually cost you?',
    body: 'Part B and Part D late enrollment penalties, estimated in real dollars from your dates. No email required.',
  },
  {
    href: '/tools/irmaa-calculator',
    icon: CircleDollarSign,
    kicker: '2 minutes',
    title: 'Does your income add a surcharge?',
    body: 'IRMAA raises Part B and Part D premiums above a certain income, based on your tax return from two years ago. See where you land and how close the next threshold is.',
  },
  {
    href: '/medicare-basics',
    icon: MessageCircleQuestion,
    kicker: 'Start here',
    title: 'Medicare, explained without the jargon',
    body: 'The guides I send people before our first call. Every Medicare term is a tap away from a plain-English definition.',
  },
] as const;

export default function HomePage() {
  const guides = getArticles('medicare-basics').slice(0, 3);
  const posts = getArticles('blog').slice(0, 2);
  const news = getLatestNews(3);

  return (
    <>
      <Hero />

      <section className="container -mt-4 pb-4">
        <Reveal>
          <TrustBar />
        </Reveal>
      </section>

      {/* ── Two ways to start ─────────────────────────────────────────── */}
      {/*
        Two kinds of visitor, two honest next steps. The left card is for
        someone who wants a date or a plain answer and is not ready to talk
        about plans: it asks for nothing. The right card is for someone who
        wants their doctors and prescriptions checked: call, book or text.
        No form here on purpose; the forms elsewhere on the site keep their
        own consent wording.
      */}
      <section className="container py-12 sm:py-14" aria-labelledby="two-ways-heading">
        <Reveal className="max-w-2xl">
          <p className="text-sm font-semibold uppercase tracking-[0.14em] text-ember-deep">
            Start where you are
          </p>
          <h2
            id="two-ways-heading"
            className="mt-3 font-display text-3xl font-bold tracking-[-0.03em] text-ink sm:text-4xl"
          >
            Two ways to start. Neither one obligates you to anything.
          </h2>
        </Reveal>

        <div className="mt-8 grid gap-5 lg:grid-cols-2">
          <Reveal className="h-full">
            <div className="flex h-full flex-col rounded-2xl border border-line bg-paper p-7 shadow-card">
              <span className="grid h-12 w-12 place-items-center rounded-xl bg-navy-soft text-navy">
                <CalendarClock className="h-6 w-6" aria-hidden="true" />
              </span>
              <h3 className="mt-5 font-display text-2xl font-bold tracking-[-0.02em] text-ink">
                &ldquo;I just need a date or a quick answer.&rdquo;
              </h3>
              <p className="mt-3 text-lg leading-relaxed text-ink-soft">
                Read at your own pace. No form, no phone number to give, nobody calling you
                back. Each page names the official Medicare source it was checked against.
              </p>
              <ul className="mt-5 grid gap-2 text-lg">
                {[
                  { href: '/medicare-enrollment-calendar', label: 'Every enrollment window and when it opens' },
                  { href: '/tools/eligibility-check', label: 'Which deadline applies to me?' },
                  { href: '/medicare-questions', label: '28 common questions, answered briefly' },
                  { href: '/answers', label: 'One question per page, in more depth' },
                ].map((link) => (
                  <li key={link.href}>
                    <Link
                      href={link.href}
                      className="inline-flex min-h-touch items-center gap-2 font-semibold text-navy underline decoration-ember decoration-2 underline-offset-4 hover:text-navy-deep"
                    >
                      {link.label}
                      <ArrowRight className="h-4 w-4" aria-hidden="true" />
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          </Reveal>

          <Reveal className="h-full">
            <div className="flex h-full flex-col rounded-2xl border border-line bg-paper p-7 shadow-card">
              <span className="grid h-12 w-12 place-items-center rounded-xl bg-navy-soft text-navy">
                <Pill className="h-6 w-6" aria-hidden="true" />
              </span>
              <h3 className="mt-5 font-display text-2xl font-bold tracking-[-0.02em] text-ink">
                &ldquo;I want help checking my doctors and prescriptions.&rdquo;
              </h3>
              <p className="mt-3 text-lg leading-relaxed text-ink-soft">
                Call, book a time or text me. I start by listening: who you see, what you
                take, and what matters to you. Then we look at your options together and
                talk through the trade-offs. There is no cost to you, and you never have to
                enroll in anything.
              </p>
              <ContactActions
                where="home-two-ways"
                layout="stack"
                size="lg"
                includeEmail={false}
                className="mt-6"
              />
            </div>
          </Reveal>
        </div>
      </section>

      {/* ── Lead capture ──────────────────────────────────────────────── */}
      {/*
        Sits between the hero's "What I actually do" card and the news feed:
        after the visitor knows who this is and what he does, and before the
        page turns into a reading list. Every other CTA on this page assumes
        someone is ready to act today; this is the only one that works for a
        reader who is months out.
      */}
      <section className="container py-14 sm:py-16">
        <Reveal className="mx-auto max-w-3xl">
          <SectionHeading
            kicker="Two dates, no pitch"
            title="Tell me your ZIP and the month you turn 65."
            body="I'll send you the two deadlines that actually apply to you. No plan pitches, no phone calls unless you ask."
          />
          <div className="mt-8">
            <DeadlineCapture />
          </div>
        </Reveal>
      </section>

      {/* ── News ──────────────────────────────────────────────────────── */}
      {news.length > 0 ? (
        <section className="container py-14 sm:py-16">
          <Reveal className="flex flex-wrap items-end justify-between gap-4">
            <SectionHeading
              kicker="Latest"
              title="What is worth knowing this week"
              body="Short updates, posted often — deadlines coming up, rules that changed, and the myth I heard most this week."
            />
            <Button asChild variant="ghost" size="md">
              <Link href="/news">All updates →</Link>
            </Button>
          </Reveal>

          <RevealGroup className="mt-9 grid gap-5 md:grid-cols-3">
            {news.map((item) => (
              <RevealItem key={item.href}>
                <NewsCard item={item} from="home" className="h-full" />
              </RevealItem>
            ))}
          </RevealGroup>
        </section>
      ) : null}

      {/* ── Tools ─────────────────────────────────────────────────────── */}
      <section className="border-y border-line bg-paper">
        <div className="container py-14 sm:py-20">
          <Reveal>
            <SectionHeading
              kicker="Self-serve tools"
              title="Get answers before you call"
              body="The no-cost tools I use with clients, plus the guides I send people before we talk."
            />
          </Reveal>

          {/*
            A plain four-column grid, deliberately. Earlier versions used a
            six-column grid with two-column spans and a hand-placed card to
            centre whatever orphan the current tool count produced — which
            had to be re-derived every time a tool was added, and was wrong
            twice. This hub keeps growing, so the layout should not care how
            many cards it holds. A short last row is fine.
          */}
          <RevealGroup className="mt-10 grid gap-5 sm:grid-cols-2 lg:grid-cols-4">
            {TOOLS.map(({ href, icon: Icon, kicker, title, body }) => (
              <RevealItem key={href}>
                <Link
                  href={href}
                  className="group flex h-full flex-col rounded-2xl border border-line bg-cream p-7 shadow-card transition-all duration-200 hover:-translate-y-0.5 hover:border-navy/30 hover:shadow-lift focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-navy"
                >
                  <span className="grid h-12 w-12 place-items-center rounded-xl bg-navy-soft text-navy">
                    <Icon className="h-6 w-6" aria-hidden="true" />
                  </span>
                  <span className="mt-5 text-sm font-semibold uppercase tracking-[0.12em] text-ember-deep">
                    {kicker}
                  </span>
                  <h3 className="mt-2 font-display text-xl font-bold tracking-[-0.02em] text-ink">
                    {title}
                  </h3>
                  <p className="mt-3 flex-1 text-base leading-relaxed text-ink-soft">{body}</p>
                  <span className="mt-5 inline-flex items-center gap-1.5 font-semibold text-navy">
                    Open it
                    <ArrowRight
                      className="h-4 w-4 transition-transform group-hover:translate-x-1"
                      aria-hidden="true"
                    />
                  </span>
                </Link>
              </RevealItem>
            ))}
          </RevealGroup>
        </div>
      </section>

      <section className="border-y border-navy-deep bg-navy-deep text-white">
        <div className="container py-14 sm:py-20">
          <Reveal className="max-w-2xl">
            <p className="text-sm font-semibold uppercase tracking-[0.14em] text-ember-soft">Not sure where to begin?</p>
            <h2 className="mt-3 font-display text-3xl font-bold tracking-[-0.03em] sm:text-4xl">Answer two questions and I will point you to the right next step.</h2>
            <p className="mt-4 text-lg leading-relaxed text-white/75">No plan recommendations, no data collection, and no pressure to contact me.</p>
          </Reveal>
          <Reveal className="mt-9">
            <TriageFlow />
          </Reveal>
        </div>
      </section>

      {/* ── Point of view ─────────────────────────────────────────────── */}
      <section className="container py-14 sm:py-20">
        <div className="grid gap-10 lg:grid-cols-2 lg:gap-16">
          <Reveal direction="left">
            <p className="text-sm font-semibold uppercase tracking-[0.14em] text-ember-deep">
              Why this site exists
            </p>
            <h2 className="mt-4 font-display text-3xl font-bold tracking-[-0.03em] text-ink sm:text-4xl">
              Most Medicare advice is written by people who want you to stop reading and
              start dialing.
            </h2>
            <p className="mt-5 text-lg leading-relaxed text-ink-soft">
              I went the other way. Everything here is written to be genuinely useful even
              if you never contact me — because if it is not useful, you have no reason to
              trust me with something this important.
            </p>
            <p className="mt-4 text-lg leading-relaxed text-ink-soft">
              I am independent, which means no carrier tells me what to recommend. And I am
              one person, which means the number on this page is my number.
            </p>
            <p className="mt-4 text-lg leading-relaxed text-ink-soft">
              I learned to do this carefully by helping my mother when she was new to
              Medicare: her doctors first, then her medications, then her options side by
              side. I still work the same way, and it starts with listening.
            </p>
            <Button asChild variant="navy" size="lg" className="mt-8">
              <Link href="/about">Read my story →</Link>
            </Button>
          </Reveal>

          <RevealGroup as="ul" className="grid gap-4 sm:grid-cols-2 lg:content-start">
            {[
              {
                stat: <CountUp value={locationLandings.length} suffix=" local areas" />,
                label: 'Bergen County, New Jersey, New York City, and Philadelphia.',
              },
              {
                stat: <CountUp value={licensedStates.length} suffix=" states" />,
                label: 'Active health licenses across the listed states.',
              },
              {
                stat: 'One person',
                label: 'You get me, not a rotating queue of strangers.',
              },
              {
                stat: 'No fee to you',
                label: 'You never pay me, and you are never required to enroll in anything.',
              },
            ].map((item) => (
              <RevealItem as="li" key={typeof item.stat === 'string' ? item.stat : item.label} className="rounded-2xl border border-line bg-paper p-6">
                <p className="font-display text-3xl font-bold tracking-[-0.02em] text-navy">
                  {item.stat}
                </p>
                <p className="mt-2 text-base leading-relaxed text-ink-soft">{item.label}</p>
              </RevealItem>
            ))}
          </RevealGroup>
        </div>
      </section>

      {/* ── Library ───────────────────────────────────────────────────── */}
      {guides.length > 0 ? (
        <section className="border-t border-line bg-paper">
          <div className="container py-14 sm:py-20">
            <Reveal>
              <SectionHeading
                kicker="The library"
                title="The guides I actually send people"
                body="Written the way I would explain it at a kitchen table. Share any of them with whoever else is helping you decide."
              />
            </Reveal>

            <RevealGroup className="mt-10 grid gap-5 md:grid-cols-2 lg:grid-cols-3">
              {guides.map((article) => (
                <RevealItem key={article.href}>
                  <ArticleCard article={article} className="h-full" />
                </RevealItem>
              ))}
            </RevealGroup>

            {/* Two-card row is constrained to the width of two of the three
                cards above it, then centred, rather than stretched full width. */}
            {posts.length > 0 ? (
              <RevealGroup className="mt-5 grid gap-5 md:grid-cols-2 lg:mx-auto lg:max-w-[calc(66.666%-0.833rem)]">
                {posts.map((article) => (
                  <RevealItem key={article.href}>
                    <ArticleCard article={article} className="h-full" />
                  </RevealItem>
                ))}
              </RevealGroup>
            ) : null}

            <Reveal className="mt-9 flex flex-wrap gap-3">
              <Button asChild variant="outline" size="lg">
                <Link href="/medicare-basics">All Medicare basics</Link>
              </Button>
              <Button asChild variant="ghost" size="lg">
                <Link href="/blog">Latest articles →</Link>
              </Button>
            </Reveal>
          </div>
        </section>
      ) : null}

      <section className="border-t border-line bg-paper">
        <div className="container py-14 sm:py-16">
          <Reveal className="max-w-2xl">
            <p className="text-sm font-semibold uppercase tracking-[0.14em] text-ember-deep">
              More from Erekle
            </p>
            <h2 className="mt-3 font-display text-3xl font-bold tracking-[-0.03em] text-ink sm:text-4xl">
              Short Medicare explanations, wherever you watch.
            </h2>
            <p className="mt-4 text-lg leading-relaxed text-ink-soft">
              Watch the latest videos on YouTube or follow Aegis Sage on Instagram. The links
              open in a new tab, so you can come back to the guides whenever you need them.
            </p>
            <SocialLinks className="mt-6" />
          </Reveal>
        </div>
      </section>

      <CtaBand where="home-cta" />
    </>
  );
}

function SectionHeading({
  kicker,
  title,
  body,
}: {
  kicker: string;
  title: string;
  body?: string;
}) {
  return (
    <div className="max-w-2xl">
      <p className="text-sm font-semibold uppercase tracking-[0.14em] text-ember-deep">
        {kicker}
      </p>
      <h2 className="mt-3 font-display text-3xl font-bold tracking-[-0.03em] text-ink sm:text-4xl">
        {title}
      </h2>
      {body ? <p className="mt-4 text-lg leading-relaxed text-ink-soft">{body}</p> : null}
    </div>
  );
}
