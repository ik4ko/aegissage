/**
 * Consent text for the lead pipeline (lp schema), as shown on the new intake
 * form (PR-04).
 *
 * ── Rules ─────────────────────────────────────────────────────────────────
 *  1. This is the ONLY source of the wording. The form renders these boxes,
 *     and `renderConsentText()` is the exact string stored in
 *     lp.consent_text_versions.rendered_text. The intake route sends its
 *     sha256 with every grant; the database refuses a grant whose hash does
 *     not match an APPROVED version (lp.consent_hash_check, G2).
 *  2. Never edit an existing version. A wording change is a new object with a
 *     new `id`, a new migration that inserts it as a draft, and Erekle's
 *     approval at /admin/consent. Approved rows are frozen in the database.
 *  3. Three separate boxes, all unchecked by default (CLAUDE.md consent rule).
 *     A grant records only the boxes that were ticked.
 *  4. scripts/test-lp-consent.mjs checks that the migration text equals
 *     `renderConsentText()` for every version listed here.
 *
 * No imports: plain Node (--experimental-strip-types) reads this file in tests.
 */

export type ConsentChannel = 'call' | 'text' | 'email';

export type ConsentTextVersion = {
  /** Primary key in lp.consent_text_versions. */
  id: string;
  language: 'en' | 'ka' | 'ru';
  /** Shown above the boxes. */
  intro: string;
  /** One label per box, in this order. */
  boxes: Record<ConsentChannel, string>;
  /** Shown under the boxes. */
  footer: string;
  /** Migration file that inserts this version. */
  migration: string;
};

export const CONSENT_CHANNEL_ORDER: readonly ConsentChannel[] = ['call', 'text', 'email'];

const WHO = 'Erekle Niniashvili of Aegis Sage';

export const CONSENT_TEXT_V1: ConsentTextVersion = {
  id: 'lp-consent-en-2026-12-v1',
  language: 'en',
  intro:
    `Choose how ${WHO} may contact you. Each box is separate and optional. ` +
    'Leave a box unchecked if you do not want that kind of contact.',
  boxes: {
    call: `${WHO} may call me at the phone number I entered about my Medicare insurance options.`,
    text:
      `${WHO} may send me text messages, including automated ones, at the phone number I entered ` +
      'about my Medicare insurance options. Message frequency varies. Message and data rates may apply. ' +
      'Reply STOP to opt out or HELP for help.',
    email: `${WHO} may email me at the email address I entered about my Medicare insurance options.`,
  },
  footer:
    'Agreeing is not a condition of buying anything. You can withdraw permission at any time by ' +
    'telling Erekle, replying STOP to a text, or using the link in an email. Submitting this form is ' +
    'a request for information, not an application, and it does not enroll you in anything.',
  migration: 'supabase/migrations/20261222000000_lp_consent_v1_backfill.sql',
};

/** Every lp consent version, oldest first. */
export const LP_CONSENT_TEXT_VERSIONS: readonly ConsentTextVersion[] = [CONSENT_TEXT_V1];

/** The version new intake forms show. Must be approved before PR-04 goes live. */
export const CURRENT_LP_CONSENT = CONSENT_TEXT_V1;

/**
 * The exact text stored and hashed. One line per part, boxes tagged with
 * their channel so the record shows which sentence belongs to which box.
 */
export function renderConsentText(v: ConsentTextVersion): string {
  return [v.intro, ...CONSENT_CHANNEL_ORDER.map((ch) => `[${ch}] ${v.boxes[ch]}`), v.footer].join('\n');
}
