'use client';

import { useEffect } from 'react';
import { advisor } from '@/lib/site';
import { trackPhoneClick, trackTextClick } from '@/lib/analytics';

/** The advisor's number as 10 digits, without the leading country code. */
const ADVISOR_DIGITS = advisor.phoneRaw.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');

/**
 * Sends GA4 `phone_click` when someone taps a tel: link to advisor.phone, and
 * `text_click` when someone taps an sms: link to the same number.
 *
 * One listener on the document, so no existing link or component changes.
 * Only the advisor's own number counts: 1-800-MEDICARE, NJSave and other
 * public numbers on the page are ignored. A tap shows intent only; it is not
 * a completed call, and a text tap is not a sent message.
 */
export function PhoneClickTracker() {
  useEffect(() => {
    function onClick(event: MouseEvent) {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const link = target.closest('a[href^="tel:"], a[href^="sms:"]');
      if (!link) return;
      const href = link.getAttribute('href') ?? '';
      // Number only: drop any ?body= / &body= part of an sms: link first.
      const digits = href
        .split(/[?&;]/)[0]
        .replace(/\D/g, '')
        .replace(/^1(?=\d{10}$)/, '');
      if (digits !== ADVISOR_DIGITS) return;
      if (href.startsWith('sms:')) trackTextClick();
      else trackPhoneClick();
    }
    document.addEventListener('click', onClick, { capture: true });
    return () => document.removeEventListener('click', onClick, { capture: true });
  }, []);

  return null;
}
