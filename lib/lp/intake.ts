/**
 * Lead pipeline intake (PR-04): validation and the pure decisions the
 * /api/intake route makes before it calls lp.intake_lead().
 *
 * Pure and alias-free on purpose (relative, extensionless imports only, no
 * 'server-only'), so scripts/test-lp-intake.mjs and the spool replay script
 * load the real module with plain Node.
 *
 * C-06: the schema is STRICT. Any key it does not name is a 400, so a page
 * that tries to send a Medicare number, a date of birth, a health condition or
 * a free-text note is refused instead of having the field silently dropped.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { FOUND_VIA, PARTS_AB, PARTS_AB_REQUIRED } from '../ai-sources';
import { scoreLead, type LeadScore } from '../lead-score';
import { CURRENT_LP_CONSENT, renderConsentText, type ConsentChannel } from './consent-text';

/** lp.leads.need_category: a fixed, non-health list (C-06). */
export const NEED_CATEGORIES = [
  'new_to_medicare',
  'review_current_plan',
  'plan_ending',
  'help_with_costs',
  'other',
] as const;
export type NeedCategory = (typeof NEED_CATEGORIES)[number];

export const LANGUAGES = ['en', 'ka', 'ru'] as const;
export const FORM_KINDS = ['web_form', 'quiz', 'booking'] as const;

/** Under this many milliseconds from form load to submit is flagged (spec §1 step 4). */
export const MIN_FILL_MS = 4000;

/** 10 US digits, with or without a leading 1 and any punctuation (same rule as the contact form). */
const PHONE_RE = /^\+?1?[\s.-]?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}$/;

const short = (max: number) => z.string().trim().max(max);

const attributionSchema = z.strictObject({
  utm_source: short(100).optional(),
  utm_medium: short(100).optional(),
  utm_campaign: short(150).optional(),
  utm_content: short(150).optional(),
  utm_term: short(150).optional(),
  gclid: short(200).optional(),
  gbraid: short(200).optional(),
  wbraid: short(200).optional(),
  fbclid: short(300).optional(),
  ttclid: short(200).optional(),
  landing_url: short(500).optional(),
  referrer_host: short(200).optional(),
  touched_at: z.iso.datetime({ offset: true }).optional(),
  partner_code: z
    .string()
    .trim()
    .regex(/^[a-z0-9-]{1,60}$/)
    .optional(),
});

export const intakeSchema = z
  .strictObject({
    /** Client UUID, also sent as the Idempotency-Key header. */
    intakeKey: z.uuid({ error: 'Please refresh the page and try again.' }),
    fullName: z.string().trim().min(2, 'Please enter your name.').max(80, 'That name is too long.'),
    phone: z
      .string()
      .trim()
      .regex(PHONE_RE, 'Please enter a 10-digit phone number.')
      .or(z.literal(''))
      .optional(),
    email: z
      .string()
      .trim()
      .max(160, 'That email address is too long.')
      .email('Please enter a valid email address.')
      .or(z.literal(''))
      .optional(),
    zip: z.string().trim().regex(/^\d{5}$/, 'Please enter a 5-digit ZIP code.'),
    /** Required: Yes, No or Not sure. Enrollment status only, never a Medicare number. */
    partAB: z.enum(PARTS_AB, { error: PARTS_AB_REQUIRED }),
    turning65: z.boolean({ error: 'Please answer whether you are turning 65 soon.' }),
    needCategory: z.enum(NEED_CATEGORIES, { error: 'Please choose what you need help with.' }),
    language: z.enum(LANGUAGES).default('en'),
    consent: z.strictObject({
      call: z.boolean(),
      text: z.boolean(),
      email: z.boolean(),
      textVersionId: z.string().max(80),
      renderedSha256: z.string().regex(/^[0-9a-f]{64}$/),
      /** The form asserts its boxes loaded unchecked; acceptance step 3 verifies it. */
      checkboxDefaultUnchecked: z.boolean(),
    }),
    /** Date.now() when the form rendered. */
    formStartedAt: z.number().int().positive(),
    pageUrl: z.string().trim().url().max(500),
    formKind: z.enum(FORM_KINDS).default('web_form'),
    attribution: attributionSchema.optional(),
    foundVia: z.enum(FOUND_VIA).or(z.literal('')).optional(),
    /** Synthetic tests only; accepted only with a fictional 555-01xx number. */
    isTest: z.boolean().optional(),
    /** Honeypot. The route checks it before validation and answers a plain 200. */
    website: z.string().max(200).optional(),
  })
  .refine((d) => d.consent.call || d.consent.text || d.consent.email, {
    message: 'Please check at least one box so Erekle knows how he may reach you.',
    path: ['consent'],
  })
  .refine((d) => !(d.consent.call || d.consent.text) || Boolean(d.phone), {
    message: 'You checked call or text. Please add your phone number.',
    path: ['phone'],
  })
  .refine((d) => !d.consent.email || Boolean(d.email), {
    message: 'You checked email. Please add your email address.',
    path: ['email'],
  })
  .refine((d) => !d.isTest || isFictionalPhone(d.phone), {
    message: 'Please check the form and try again.',
    path: ['isTest'],
  })
  // K-06: the email address is kept only when the email box was checked.
  .transform((d) => (d.consent.email ? d : { ...d, email: '' }));

export type IntakeInput = z.input<typeof intakeSchema>;
export type IntakePayload = z.output<typeof intakeSchema>;

/** +1 and 10 digits, or null. Mirrors lp.normalize_us_phone(). */
export function normalizeUsPhone(raw: string | null | undefined): string | null {
  const d = (raw ?? '').replace(/\D/g, '');
  if (/^1[2-9]\d{9}$/.test(d)) return `+${d}`;
  if (/^[2-9]\d{9}$/.test(d)) return `+1${d}`;
  return null;
}

/** NXX-555-0100 to 0199: reserved for fiction, so never a real lead. */
export function isFictionalPhone(raw: string | null | undefined): boolean {
  const e164 = normalizeUsPhone(raw);
  return Boolean(e164 && /^\+1[2-9]\d{2}55501\d{2}$/.test(e164));
}

/** State from the first three ZIP digits. Mirrors lp.state_from_zip(). */
export function stateFromZip(zip: string): 'NJ' | 'NY' | 'PA' | 'OTHER' | null {
  if (!/^\d{5}$/.test(zip)) return null;
  const p = Number(zip.slice(0, 3));
  if (p >= 70 && p <= 89) return 'NJ';
  if (p === 5 || p === 63 || (p >= 100 && p <= 149)) return 'NY';
  if (p >= 150 && p <= 196) return 'PA';
  return 'OTHER';
}

/** The text the form showed, hashed exactly as the database hashes it. */
export function currentConsentSha256(): string {
  return createHash('sha256').update(renderConsentText(CURRENT_LP_CONSENT), 'utf8').digest('hex');
}

export type ConsentCheck =
  | { ok: true }
  | { ok: false; reason: 'stale_version' | 'hash_mismatch' };

/**
 * The page must have shown the current wording. A page left open across a
 * wording change gets "please refresh" instead of a grant against text the
 * person never saw.
 */
export function checkConsentText(p: IntakePayload): ConsentCheck {
  if (p.consent.textVersionId !== CURRENT_LP_CONSENT.id) return { ok: false, reason: 'stale_version' };
  if (p.consent.renderedSha256 !== currentConsentSha256()) return { ok: false, reason: 'hash_mismatch' };
  return { ok: true };
}

export function consentChannels(p: IntakePayload): ConsentChannel[] {
  return (['call', 'text', 'email'] as const).filter((ch) => p.consent[ch]);
}

/** States next door to the service area: a mismatch from these is ordinary commuting. */
const NEARBY_REGIONS = new Set(['NJ', 'NY', 'PA', 'CT', 'DE']);

export type FraudSignals = {
  formStartedAt: number;
  now: number;
  /** Vercel's x-vercel-ip-country (e.g. "US"), if present. */
  ipCountry?: string | null;
  /** Vercel's x-vercel-ip-country-region (e.g. "NJ"), if present. */
  ipRegion?: string | null;
  zip: string;
  ip?: string | null;
};

/**
 * Flags the app can see. Velocity (same network, last 10 minutes) is added by
 * the database, where the history is. Points per flag live in
 * lp.app_config.fraud_weights.
 *
 * IP/ZIP mismatch is weak on purpose: adult children often fill the form for a
 * parent from another state. It only flags a ZIP in the service area reached
 * from a region that is not nearby.
 */
export function appFraudFlags(s: FraudSignals): string[] {
  const flags: string[] = [];
  const elapsed = s.now - s.formStartedAt;
  if (elapsed < MIN_FILL_MS) flags.push('too_fast');
  if (!s.ip) flags.push('no_ip');
  const country = (s.ipCountry ?? '').toUpperCase();
  if (country && country !== 'US') flags.push('ip_non_us');
  const region = (s.ipRegion ?? '').toUpperCase();
  const zipState = stateFromZip(s.zip);
  if (country === 'US' && region && zipState && zipState !== 'OTHER' && !NEARBY_REGIONS.has(region)) {
    flags.push('ip_state_mismatch');
  }
  return flags;
}

const PAID_MEDIUMS = new Set(['cpc', 'ppc', 'paid', 'paid_social', 'paidsocial', 'paid-social', 'cpm', 'display']);

/** Paid traffic is held to the paid geo list (NJ, NY); organic to NJ, NY, PA. */
export function isPaidTraffic(a: IntakePayload['attribution']): boolean {
  if (!a) return false;
  if (a.gclid || a.gbraid || a.wbraid) return true;
  return PAID_MEDIUMS.has((a.utm_medium ?? '').toLowerCase());
}

export function sourceChannel(a: IntakePayload['attribution']): string {
  const src = (a?.utm_source ?? '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 40);
  if (src) return src;
  if (a?.partner_code) return 'partner';
  return 'organic';
}

/** foundVia → lp.attribution_touches.self_reported_source. */
export function selfReportedSource(v: IntakePayload['foundVia']): string | null {
  if (!v) return null;
  return v === 'referral' ? 'friend_family' : v;
}

/**
 * Grade with the protected scoreLead(), unchanged. This adapter only maps the
 * new form's answers onto inputs scoreLead() already understands:
 *   plan_ending          → timing "now" (the plan stops; a choice is due)  → A
 *   turning65            → age "turning-65"                                → B
 *   review_current_plan  → the existing review topic (B during AEP)
 *   other / help_with_costs → no extra signal
 */
export function gradeLead(p: IntakePayload, now: Date): LeadScore {
  const answers: Record<string, string> = {};
  if (p.needCategory === 'plan_ending') answers.timing = 'now';
  if (p.turning65) answers.age = 'turning-65';
  const topic =
    p.needCategory === 'review_current_plan'
      ? 'I want to review my current coverage'
      : p.needCategory === 'new_to_medicare'
        ? 'I am turning 65 soon'
        : p.needCategory === 'other'
          ? 'Something else'
          : null;
  return scoreLead({
    topic,
    preferredContact: p.consent.call ? 'phone' : p.consent.text ? 'text' : 'email',
    source: `lp-${p.formKind}`,
    answers,
    partsAB: p.partAB,
    foundVia: p.foundVia || null,
    now,
  });
}

/** Argument for lp.intake_lead(p jsonb). snake_case = database names. */
export type IntakeRpcPayload = {
  intake_key: string;
  intake_path: 'web' | 'spool_replay';
  captured_at: string;
  full_name: string;
  phone: string | null;
  email: string | null;
  zip: string;
  part_ab: 'yes' | 'no' | 'not_sure';
  turning_65: boolean;
  need_category: NeedCategory;
  language_pref: (typeof LANGUAGES)[number];
  source_channel: string;
  lead_grade: LeadScore;
  paid: boolean;
  is_test: boolean;
  fraud_flags: string[];
  consent: {
    channels: ConsentChannel[];
    text_version_id: string;
    rendered_sha256: string;
    source: (typeof FORM_KINDS)[number];
    ip: string | null;
    user_agent: string | null;
    page_url: string;
    checkbox_default_unchecked: boolean;
  };
  attribution: Record<string, string>;
};

export function buildRpcPayload(
  p: IntakePayload,
  ctx: { now: Date; ip: string | null; userAgent: string | null; fraudFlags: string[] },
): IntakeRpcPayload {
  const attribution: Record<string, string> = {};
  for (const [k, v] of Object.entries(p.attribution ?? {})) if (v) attribution[k] = v;
  const self = selfReportedSource(p.foundVia);
  if (self) attribution.self_reported_source = self;

  return {
    intake_key: p.intakeKey,
    intake_path: 'web',
    captured_at: ctx.now.toISOString(),
    full_name: p.fullName,
    phone: normalizeUsPhone(p.phone),
    email: p.email ? p.email.toLowerCase() : null,
    zip: p.zip,
    part_ab: p.partAB === 'not-sure' ? 'not_sure' : p.partAB,
    turning_65: p.turning65,
    need_category: p.needCategory,
    language_pref: p.language,
    source_channel: sourceChannel(p.attribution),
    lead_grade: gradeLead(p, ctx.now),
    paid: isPaidTraffic(p.attribution),
    is_test: p.isTest === true || isFictionalPhone(p.phone),
    fraud_flags: ctx.fraudFlags,
    consent: {
      channels: consentChannels(p),
      text_version_id: p.consent.textVersionId,
      rendered_sha256: p.consent.renderedSha256,
      source: p.formKind,
      ip: ctx.ip,
      user_agent: ctx.userAgent ? ctx.userAgent.slice(0, 500) : null,
      page_url: p.pageUrl,
      checkbox_default_unchecked: p.consent.checkboxDefaultUnchecked,
    },
    attribution,
  };
}

/** What lp.intake_lead() returns. */
export type IntakeResult = {
  lead_id: string;
  replayed: boolean;
  grade: LeadScore | null;
  state: string | null;
  geo_in_scope: boolean;
  duplicate_of: string | null;
  fraud_score: number;
  qualified: boolean;
};

/** One encrypted object in Vercel Blob `intake-spool/`, written when Supabase is down. */
export type SpoolEnvelope = {
  v: 1;
  spooled_at: string;
  reason: string;
  rpc: IntakeRpcPayload;
};

export const SPOOL_PREFIX = 'intake-spool/';

export function spoolPathFor(rpc: IntakeRpcPayload): string {
  return `${SPOOL_PREFIX}${rpc.captured_at.slice(0, 10)}/${rpc.intake_key}.age`;
}

/** A spooled payload replays as spool_replay, keeping its original capture time. */
export function toReplayPayload(env: SpoolEnvelope): IntakeRpcPayload {
  if (env.v !== 1) throw new Error(`unknown spool envelope version ${String((env as { v: unknown }).v)}`);
  return { ...env.rpc, intake_path: 'spool_replay' };
}
