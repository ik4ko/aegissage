import { z } from 'zod';
import { FOUND_VIA, PARTS_AB, PARTS_AB_LEGACY, PARTS_AB_REQUIRED } from '../ai-sources';

export const CONTACT_TOPICS = [
  'I am turning 65 soon',
  'I am losing employer coverage',
  'I want to review my current coverage',
  'I am helping a parent or relative',
  'Something else',
] as const;

export const PREFERRED_CONTACT = ['phone', 'text', 'email'] as const;

/** 10 US digits, with or without a leading 1 and any punctuation. */
const phoneRegex = /^\+?1?[\s.-]?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}$/;

export const contactSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(2, 'Please enter your name.')
      .max(80, 'That name is too long.'),
    email: z
      .string()
      .trim()
      .max(160, 'That email address is too long.')
      .email('Please enter a valid email address.')
      .or(z.literal(''))
      .optional(),
    phone: z
      .string()
      .trim()
      .regex(phoneRegex, 'Please enter a 10-digit phone number.')
      .or(z.literal(''))
      .optional(),
    zip: z
      .string()
      .trim()
      .regex(/^\d{5}$/, 'Please enter a 5-digit ZIP code.')
      .or(z.literal(''))
      .optional(),
    /*
      Optional, labelled optional. An untouched <select> submits '' (its
      placeholder option), which used to fail the enum and block the whole
      form with "Invalid option". '' now means "not answered" and is stored
      as no topic, exactly like leaving the field out.
    */
    topic: z.preprocess(
      (value) => (value === '' || value === null ? undefined : value),
      z.enum(CONTACT_TOPICS).optional(),
    ),
    preferredContact: z.enum(PREFERRED_CONTACT).default('phone'),
    /*
      No free-text box (lead machine PR-02, spec K-07, Dec 2026). A free-text
      field is where health details, Medicare numbers and medications turn up,
      and nothing on a lead form may capture those. There is deliberately no
      `message` key: zod drops unknown keys, so a page left open from before
      this change still submits, and whatever was typed is never stored,
      emailed or sent to the CRM.
    */
    /** Where the submission came from, e.g. "eligibility-quiz" or "about". */
    source: z.string().trim().max(80).default('contact-form'),
    /** Optional quiz answers attached to a submission from the quiz. */
    context: z.record(z.string(), z.string()).optional(),
    consent: z.literal(true, {
      error: 'Please check the box so I know it is okay to contact you.',
    }),
    /**
     * Standalone SMS permission.
     *
     * Optional and defaulting to false. It must NEVER be derived from
     * `phone` being present or from `preferredContact === 'text'` — a
     * preference for texting is not consent to automated messaging, and
     * treating it as such is the exact TCPA failure mode. The API route and
     * lib/notify/sms.ts both re-check the stored value at send time.
     */
    /*
      Required: Yes, No or Not sure. An unanswered radio group arrives as
      '', null or undefined and all three get the same message. Answers from
      the older four-choice question are mapped first (PARTS_AB_LEGACY) so a
      page left open across the deploy still submits.
    */
    partsAB: z.preprocess(
      (value) => (typeof value === 'string' && value in PARTS_AB_LEGACY ? PARTS_AB_LEGACY[value] : value),
      z.enum(PARTS_AB, { error: PARTS_AB_REQUIRED }),
    ),
    /*
      Optional, fixed-list answer. `''` is what an untouched <select>
      submits, so it is accepted and treated as "not answered".
    */
    foundVia: z.enum(FOUND_VIA).or(z.literal('')).optional(),
    consentSms: z.boolean().optional().default(false),
    /** Standalone permission for future marketing/educational email. */
    consentMarketing: z.boolean().optional().default(false),
    /**
     * Set by the /book interstitial only.
     *
     * 'intent' means the visitor completed the interstitial and was
     * redirected to Google Calendar. It is NOT proof they finished booking —
     * nothing reads Calendar back. See the migration comment.
     */
    bookingStatus: z.enum(['intent']).optional(),
    /**
     * Honeypot — real people leave this empty. It deliberately accepts any
     * value: rejecting it here would return a validation error that tells a
     * bot exactly which field to stop filling. The API route checks it and
     * returns a plain 200 instead.
     */
    website: z.string().max(200).optional(),
  })
  .refine((data) => Boolean(data.email) || Boolean(data.phone), {
    message: 'Please give me either an email address or a phone number so I can reach you.',
    path: ['email'],
  })
  .refine((data) => data.preferredContact !== 'email' || Boolean(data.email), {
    message: 'You chose email — please add your email address.',
    path: ['email'],
  })
  .refine(
    (data) => !(data.preferredContact === 'phone' || data.preferredContact === 'text') || Boolean(data.phone),
    {
      message: 'You chose phone or text — please add your phone number.',
      path: ['phone'],
    },
  );

export type ContactInput = z.input<typeof contactSchema>;
export type ContactPayload = z.output<typeof contactSchema>;
