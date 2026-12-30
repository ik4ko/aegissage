/**
 * Creative registry form (lead pipeline PR-11). Pure module: turns the posted
 * /admin/assets form into (1) the linter input and (2) the JSON that
 * lp.agent_save_asset takes, and database refusals into plain sentences.
 *
 * The linter runs on the server (never in the browser), on exactly the text
 * that is stored. The database checks the result's shape and re-checks the
 * hardest rules itself (see the PR-11 migration), so a bypassed form still
 * cannot store a "pass" for text without the disclaimer.
 *
 * These text boxes hold the agent's OWN marketing copy (scripts, captions,
 * ad text). They never hold anything about a person: no client names, no
 * health details. That is said next to the boxes on the page.
 */
import {
  ASSET_TYPES,
  CARRIER_APPROVALS,
  CHECKLIST_LABEL,
  IMAGE_TAGS,
  LANGUAGES,
  lintCreative,
  type AssetType,
  type CarrierApproval,
  type Language,
  type LintResult,
} from '../lint';

type FormLike = {
  get(name: string): FormDataEntryValue | null;
  getAll(name: string): FormDataEntryValue[];
  keys?: () => IterableIterator<string>;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const ANGLE_RE = /^A-?[A-Z0-9]{1,8}(-[A-Z0-9]{1,8}){0,3}$/;
export const HOOK_RE = /^H[0-9]{1,2}$/;
export const LENGTH_RE = /^[a-z0-9]{1,6}$/;
export const CONCEPT_RE = /^[A-Za-z0-9-]{1,24}$/;
export const REF_RE = /^[A-Za-z0-9._:/-]{1,64}$/;

export const FORMATS = ['vid', 'img', 'post', 'page', 'email', 'sms', 'script'] as const;
export type Format = (typeof FORMATS)[number];
export const FORMAT_TYPE: Record<Format, AssetType> = {
  vid: 'video', img: 'image', post: 'post', page: 'page', email: 'email_template', sms: 'sms_template', script: 'script',
};
export const FORMAT_LABEL: Record<Format, string> = {
  vid: 'Video', img: 'Image ad', post: 'Social post', page: 'Landing page', email: 'Email', sms: 'Text message',
  script: 'Script (before recording)',
};
export const LANGUAGE_LABEL: Record<Language, string> = { en: 'English', ka: 'Georgian', ru: 'Russian' };
export const IMAGE_TAG_LABEL: Record<string, string> = {
  medicare_card: 'A Medicare card', cms_logo: 'The CMS logo', hhs_logo: 'The HHS logo',
};
/** Angle IDs from docs/lead-machine/angle-registry.md (suggestions; any ID in the pattern works). */
export const KNOWN_ANGLES = ['A-T65-GI', 'A-LOCAL', 'A-T64', 'A-SIMPLE', 'A-MAIL', 'A-QUIZ', 'A-WEBINAR', 'A-NJ-T65'];

const FIELDS = ['key', 'angle_id', 'hook_id', 'format', 'length', 'concept_id', 'language', 'copy', 'captions', 'end_card',
  'form_html', 'carrier_approval', 'carrier_approval_id', 'image_tag', ...Object.keys(CHECKLIST_LABEL).map((k) => `check_${k}`)];

const str = (f: FormLike, k: string) => {
  const v = f.get(k);
  return typeof v === 'string' ? v : '';
};

export type ParsedAsset =
  | { ok: true; payload: Record<string, unknown>; lint: LintResult }
  | { ok: false; code: string };

export function parseAssetForm(f: FormLike, now: Date = new Date()): ParsedAsset {
  if (typeof f.keys === 'function') {
    for (const k of f.keys()) if (!FIELDS.includes(k) && !k.startsWith('$ACTION')) return { ok: false, code: 'extra_field' };
  }
  const key = str(f, 'key').trim();
  if (!UUID_RE.test(key)) return { ok: false, code: 'bad_key' };
  const angle = str(f, 'angle_id').trim().toUpperCase();
  if (!ANGLE_RE.test(angle)) return { ok: false, code: 'bad_angle' };
  const hook = str(f, 'hook_id').trim().toUpperCase();
  if (!HOOK_RE.test(hook)) return { ok: false, code: 'bad_hook' };
  const format = str(f, 'format') as Format;
  if (!(FORMATS as readonly string[]).includes(format)) return { ok: false, code: 'bad_format' };
  const length = str(f, 'length').trim().toLowerCase();
  if (!LENGTH_RE.test(length)) return { ok: false, code: 'bad_length' };
  const concept = str(f, 'concept_id').trim();
  if (concept && !CONCEPT_RE.test(concept)) return { ok: false, code: 'bad_concept' };
  const language = str(f, 'language') as Language;
  if (!(LANGUAGES as readonly string[]).includes(language)) return { ok: false, code: 'bad_language' };
  const carrierApproval = (str(f, 'carrier_approval') || 'NONE') as CarrierApproval;
  if (!(CARRIER_APPROVALS as readonly string[]).includes(carrierApproval)) return { ok: false, code: 'bad_carrier_approval' };
  const carrierApprovalId = str(f, 'carrier_approval_id').trim();
  if (carrierApproval === 'APPROVED' && !REF_RE.test(carrierApprovalId)) return { ok: false, code: 'bad_carrier_approval' };

  const copy = str(f, 'copy').replace(/\r\n/g, '\n').trim();
  const captions = str(f, 'captions').replace(/\r\n/g, '\n').split('\n').map((s) => s.trim()).filter(Boolean);
  const endCard = str(f, 'end_card').replace(/\r\n/g, '\n').trim();
  const formHtml = str(f, 'form_html').replace(/\r\n/g, '\n').trim();
  if (!copy) return { ok: false, code: 'bad_content' };
  if (copy.length > 20000 || endCard.length > 2000 || formHtml.length > 20000 || captions.length > 40
      || captions.some((c) => c.length > 200)) {
    return { ok: false, code: 'bad_content' };
  }
  const imageTags = f.getAll('image_tag').map(String);
  if (!imageTags.every((t) => (IMAGE_TAGS as readonly string[]).includes(t))) return { ok: false, code: 'extra_field' };
  const checklist: Record<string, boolean> = {};
  for (const k of Object.keys(CHECKLIST_LABEL)) if (f.get(`check_${k}`) === 'on') checklist[k] = true;

  const assetType = FORMAT_TYPE[format];
  if (!(ASSET_TYPES as readonly string[]).includes(assetType)) return { ok: false, code: 'bad_format' };

  const lint = lintCreative({
    assetType, language,
    content: { copy, captions, endCard, formHtml },
    imageTags, carrierApproval, carrierApprovalId: carrierApproval === 'APPROVED' ? carrierApprovalId : null,
    checklist, now,
  });
  // Image tags ticked at upload are part of the proof; keep them with the result.
  const lintStored = { ...lint, image_tags: imageTags } as LintResult & { image_tags: string[] };

  const content: Record<string, unknown> = { copy };
  if (captions.length) content.captions = captions;
  if (endCard) content.end_card = endCard;
  if (formHtml) content.form_html = formHtml;

  const payload: Record<string, unknown> = {
    key, angle_id: angle, hook_id: hook, format, length, language, content,
    carrier_approval: carrierApproval, lint: lintStored,
  };
  if (concept) payload.concept_id = concept;
  if (carrierApproval === 'APPROVED') payload.carrier_approval_id = carrierApprovalId;
  return { ok: true, payload, lint: lintStored };
}

// ── refusals in plain language ────────────────────────────────────────────

export const ASSET_ERROR: Record<string, string> = {
  bad_angle: 'Angle ID: like A-T65-GI or A-LOCAL (capital letters, digits, dashes).',
  bad_hook: 'Hook ID: H and a number, like H1.',
  bad_format: 'Pick the format.',
  bad_length: 'Length: seconds for a video (like 45), or a short code like 1x1.',
  bad_concept: 'Concept ID: letters, digits and dashes only.',
  bad_language: 'Pick the language.',
  bad_carrier_approval: 'An approved carrier review needs its approval ID (letters, digits and . _ : / - only).',
  bad_content: 'Paste the text. Limits: 20,000 characters of copy, 2,000 on the end card, 40 captions of 200.',
  bad_lint: 'The linter did not run, so nothing was saved. Try again.',
  lint_mismatch: 'The database re-checked the text and it does not pass (disclaimer, SHIP, carrier name or free-text box). Nothing was saved.',
  not_found: 'That version was not found.',
  changed: 'The text changed after this page loaded. Read it again before approving.',
  not_linted: 'Only a version that passed every check can be approved.',
  already_approved: 'That version is already approved.',
  not_newest: 'A newer version exists. Approve the newest one.',
  needs_carrier_approval: 'The text names an insurance company. Save a new version with the carrier approval ID first (G4).',
  bad_transition: 'That status change is not allowed. A killed or retired asset never comes back; save a new version.',
  bad_status: 'Pick a status.',
  bad_platform: 'Pick where it runs from the list.',
  ma_oep_no_switch: 'This asset asks people to switch plans. It cannot go live from January 1 to March 31.',
  extra_field: 'The form had an unexpected field. Reload the page.',
  bad_key: 'Reload the page and try again.',
};

export function assetErrorCode(message: string | null | undefined): string {
  const m = /^([a-z_]+):/.exec(message ?? '');
  if (m && ASSET_ERROR[m[1]]) return m[1];
  return 'error';
}

export const assetErrorText = (code: string | null | undefined) =>
  (code && ASSET_ERROR[code]) || 'That did not go through. Nothing was saved.';

export const STATUS_TEXT: Record<string, string> = {
  draft: 'Draft — did not pass the checks',
  linted: 'Passed the checks — waiting for your approval',
  approved: 'Approved — ready to publish by hand',
  live: 'Live',
  paused: 'Paused',
  killed: 'Stopped for good',
  retired: 'Retired',
};

export const PLATFORMS = ['meta', 'google_ads', 'youtube', 'nextdoor', 'organic', 'email', 'website', 'partner', 'tiktok'] as const;
export const PLATFORM_LABEL: Record<string, string> = {
  meta: 'Facebook / Instagram', google_ads: 'Google Ads', youtube: 'YouTube', nextdoor: 'Nextdoor', organic: 'Own social posts',
  email: 'Email', website: 'Website', partner: 'Partner', tiktok: 'TikTok',
};
