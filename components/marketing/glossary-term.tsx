'use client';

import { useState } from 'react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { glossary, isGlossaryKey } from '@/lib/glossary';
import { trackGlossaryOpen } from '@/lib/analytics';
import Link from 'next/link';
import { cn } from '@/lib/utils';

/**
 * Inline jargon explainer. Click/tap driven rather than hover, because the
 * site rule is that nothing may depend on hover — this has to work identically
 * for a thumb, a mouse and a keyboard.
 *
 * The trigger is a link to the term's full glossary entry, not a <button>.
 * Reader modes (Safari Reader, Firefox Reader) and many text extractors used
 * by search and AI tools drop <button> elements, which left sentences like
 * "Your  is the one window" with the term missing. Link text survives all of
 * them. With JavaScript the click opens the popup instead of navigating;
 * without it, the link goes to the glossary entry. There is no visually
 * hidden "what this means" text any more: reader modes ignore CSS and would
 * print it mid-sentence. Radix marks the trigger with aria-haspopup="dialog"
 * and aria-expanded, which tells a screen reader a definition opens.
 *
 * The open state is controlled here because the click handler has to call
 * preventDefault (to stop the navigation), and Radix skips its own toggle
 * when the event is already default-prevented.
 *
 * Usage in MDX:  <G k="irmaa" />  or  <G k="part-b">Part B premium</G>
 */
export function GlossaryTerm({
  k,
  children,
  className,
}: {
  k: string;
  children?: React.ReactNode;
  /** Extra classes for the trigger, e.g. a full 48px row when it stands alone in a list. */
  className?: string;
}) {
  if (!isGlossaryKey(k)) {
    // A typo'd key should degrade to plain text, never crash an article.
    if (process.env.NODE_ENV !== 'production') {
      console.warn(`[glossary] unknown term key: "${k}"`);
    }
    return <>{children ?? k}</>;
  }

  const entry = glossary[k];
  const label = children ?? entry.term;

  return (
    <GlossaryPopover k={k} term={entry.term} definition={entry.definition} className={className}>
      {label}
    </GlossaryPopover>
  );
}

function GlossaryPopover({
  k,
  term,
  definition,
  className,
  children,
}: {
  k: string;
  term: string;
  definition: string;
  className?: string;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const entry = { term, definition };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <a
          href={`/medicare-glossary#${k}`}
          onClick={(event) => {
            event.preventDefault();
            if (!open) trackGlossaryOpen(k);
            setOpen(!open);
          }}
          className={cn(
            'inline items-baseline rounded px-0.5 text-left font-semibold text-navy underline decoration-ember decoration-dotted decoration-2 underline-offset-4 hover:decoration-solid focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-navy',
            className,
          )}
        >
          {children}
        </a>
      </PopoverTrigger>
      {/* Radix renders the content as role="dialog", which needs its own
          accessible name — the trigger's name does not carry over. */}
      <PopoverContent aria-label={`${entry.term}: definition`}>
        <p className="font-display text-lg font-semibold text-ink">{entry.term}</p>
        <p className="mt-2 text-base leading-relaxed text-ink-soft">{entry.definition}</p>
        {/* Every key in lib/glossary.ts has an entry of the same slug in the
            full glossary; scripts/test-glossary.mjs fails if one goes missing. */}
        <p className="mt-3">
          <Link
            href={`/medicare-glossary#${k}`}
            className="inline-flex min-h-touch items-center text-base font-semibold text-navy underline underline-offset-4"
          >
            Full entry and source
          </Link>
        </p>
      </PopoverContent>
    </Popover>
  );
}
