'use client';

import { useEffect } from 'react';
import { advisor } from '@/lib/site';
import { trackPhoneClick } from '@/lib/analytics';

/** The advisor's number as 10 digits, without the leading country code. */
const ADVISOR_DIGITS = advisor.phoneRaw.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');

/**
 * Sends GA4 `phone_click` when someone taps a tel: link to advisor.phone.
 *
 * One listener on the document, so no existing link or component changes.
 * Only the advisor's own number counts: 1-800-MEDICARE, NJSave and other
 * public numbers on the page are ignored. A tap shows intent only; it is not
 * a completed call.
 */
export function PhoneClickTracker() {
  useEffect(() => {
    function onClick(event: MouseEvent) {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const link = target.closest('a[href^="tel:"]');
      if (!link) return;
      const digits = (link.getAttribute('href') ?? '')
        .replace(/\D/g, '')
        .replace(/^1(?=\d{10}$)/, '');
      if (digits === ADVISOR_DIGITS) trackPhoneClick();
    }
    document.addEventListener('click', onClick, { capture: true });
    return () => document.removeEventListener('click', onClick, { capture: true });
  }, []);

  return null;
}
