'use client';

import { CalendarClock, Mail, MessageSquareText, Phone } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { advisor, contactHrefs, features, TEXT_NOTE } from '@/lib/site';
import { trackContactIntent } from '@/lib/analytics';

/**
 * Direct call / text / email actions. These are plain tel:, sms: and mailto:
 * links — the fastest path to a conversation. Every placement passes a `where`
 * so the funnel report can tell which surface actually produces contact.
 */

type Props = {
  /** Analytics id for the surface this is rendered on. */
  where: string;
  layout?: 'row' | 'stack';
  size?: 'md' | 'lg' | 'xl';
  className?: string;
  /** Show the email action alongside call and text. */
  includeEmail?: boolean;
  /** False on /book itself, where a "Book a Time" button would loop back. */
  includeBook?: boolean;
  /**
   * Set on dark backgrounds (the navy CTA band). The default outline and
   * ghost styles are navy-on-light and become unreadable on navy — this
   * switches them to the light-on-dark equivalents.
   */
  onDark?: boolean;
  /** Button text in another language. Defaults to the English labels. */
  labels?: { call: string; book: string; text: string; email: string };
};

export function ContactActions({
  where,
  layout = 'row',
  size = 'lg',
  className,
  includeEmail = true,
  includeBook = true,
  onDark = false,
  labels,
}: Props) {
  const darkFocus = onDark
    ? 'focus-visible:ring-white focus-visible:ring-offset-navy-deep'
    : undefined;

  return (
    <div className={className}>
    <div
      className={cn(
        'flex gap-3',
        layout === 'row' ? 'flex-col sm:flex-row sm:flex-wrap sm:items-center' : 'flex-col',
      )}
    >
      <Button asChild size={size} variant="primary" className={cn(darkFocus)}>
        <a href={contactHrefs.tel} onClick={() => trackContactIntent('call', where)}>
          <Phone className="h-5 w-5" aria-hidden="true" />
          {labels?.call ?? `Call ${advisor.phone}`}
        </a>
      </Button>

      {includeBook ? (
      <Button asChild size={size} variant="primary" className={cn(darkFocus)}>
        <a
          href={contactHrefs.booking}
          onClick={() => trackContactIntent('book', where)}
        >
          <CalendarClock className="h-5 w-5" aria-hidden="true" />
          {labels?.book ?? 'Book a Time'}
        </a>
      </Button>
      ) : null}

      {features.textButton ? (
      <Button
        asChild
        size={size}
        variant="outline"
        className={cn(darkFocus, onDark && 'border-white/40 bg-transparent text-white hover:border-white hover:bg-white/10')}
      >
        {/*
          Named, not "Text me". Screen readers and voice control surface
          buttons out of context ("Text me" — text who?), and these three sit
          next to each other, so the label has to stand alone.
        */}
        <a href={contactHrefs.sms} onClick={() => trackContactIntent('text', where)}>
          <MessageSquareText className="h-5 w-5" aria-hidden="true" />
          {labels?.text ?? `Text ${advisor.firstName}`}
        </a>
      </Button>
      ) : null}

      {includeEmail ? (
        <Button
          asChild
          size={size}
          variant="ghost"
          className={cn(darkFocus, onDark && 'text-white underline underline-offset-4 hover:bg-white/10')}
        >
          <a href={contactHrefs.mailto} onClick={() => trackContactIntent('email', where)}>
            <Mail className="h-5 w-5" aria-hidden="true" />
            {labels?.email ?? `Email ${advisor.firstName}`}
          </a>
        </Button>
      ) : null}
    </div>
    {features.textButton && !labels ? (
      // English pages only: translated pages pass `labels` and keep their own wording.
      <p className={cn('mt-3 text-base', onDark ? 'text-white/90' : 'text-ink-soft')}>
        {TEXT_NOTE}
      </p>
    ) : null}
    </div>
  );
}
