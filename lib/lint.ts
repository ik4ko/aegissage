/**
 * Creative linter (lead pipeline PR-11, spec §7). Versioned. A FAIL finding
 * blocks approval (G1): the database refuses `approved_at` unless the stored
 * result says `pass: true` (CHECK approve_needs_lint), and
 * lp.agent_save_asset re-checks the hardest rules itself.
 *
 * Input is the TEXT of one asset version: the copy (script, ad text, page or
 * email body), the on-screen captions, the end card, and any form HTML, plus
 * the upload checklist and the image tags ticked at upload. Output is plain
 * findings an agent can act on, stored whole in
 * creative_assets.compliance_lint_result.
 *
 * Pure module: no server-only import, so node test scripts and the
 * `npm run lint:creative` CLI can load it.
 *
 * Rules (spec §7 table, invariants in CLAUDE.md):
 *   L-01 "free" near plan/premium/benefit words      C-02
 *   L-02 superlatives, guarantees, "you qualify"     C-02
 *   L-03 false urgency (allowed only with a real enrollment-window date)
 *   L-04 a $ amount or % without a [src: ….gov] tag  C-02, C-03
 *   L-05 carrier names without carrier approval      C-03 (G4)
 *   L-06 benefit dollar amounts                      C-03
 *   L-07 benefit framing sentence                    C-03
 *   L-08 government implication (words + image tags) C-04
 *   L-09 TPMO disclaimer present (exact CMS wording) C-01
 *   L-10 any phone number other than the public one  SALES_LINE
 *   L-11 review incentives / review claims           C-09, C-10
 *   L-12 health or identity capture in a form        C-06
 *   L-13 SHIP mention                                K-03
 *   L-14 asking Medicare Advantage members to switch (Dec 20 2026 decision:
 *        not between Jan 1 and Mar 31; enforced again when going live)
 *   CHECKLIST  recording/upload checklist complete; captions ≤ 7 words
 */
import { advisor, compliance, tpmoCountsByArea, TPMO_AREAS, TPMO_FALLBACK_SCOPE, type TpmoAreaKey } from './site';
import { TPMO_GENERIC_EN, TPMO_PREFIX_EN } from './lp/tpmo-config';

/** Bump on ANY rule change. Stored with every result. */
export const LINT_VERSION = 'creative-lint-2026-12-29.1';

export const ASSET_TYPES = ['video', 'image', 'page', 'post', 'email_template', 'sms_template', 'script'] as const;
export type AssetType = (typeof ASSET_TYPES)[number];
export const LANGUAGES = ['en', 'ka', 'ru'] as const;
export type Language = (typeof LANGUAGES)[number];
export const CARRIER_APPROVALS = ['NONE', 'PENDING', 'APPROVED'] as const;
export type CarrierApproval = (typeof CARRIER_APPROVALS)[number];

/** Image tags set at upload (spec §7 L-08). Any of these in frame = FAIL. */
export const IMAGE_TAGS = ['medicare_card', 'cms_logo', 'hhs_logo'] as const;
export type ImageTag = (typeof IMAGE_TAGS)[number];

export type LintContent = {
  /** Script, ad text, page body, email body or SMS text. */
  copy: string;
  /** On-screen captions, one per line (video, image, post). */
  captions?: string[];
  /** On-screen end card / footer, where the disclaimer usually sits. */
  endCard?: string;
  /** Form markup on a page or email, if any. */
  formHtml?: string;
};

export type LintInput = {
  assetType: AssetType;
  language: Language;
  content: LintContent;
  imageTags?: string[];
  carrierApproval: CarrierApproval;
  carrierApprovalId?: string | null;
  checklist?: Record<string, boolean>;
  /** For L-14 (Jan 1–Mar 31 in Eastern time). Defaults to now. */
  now?: Date;
};

export type Finding = {
  rule: string;
  severity: 'fail' | 'warn';
  message: string;
  /** The words that tripped the rule (short; asset text has no PII). */
  excerpt?: string;
};

export type LintResult = {
  pass: boolean;
  version: string;
  linted_at: string;
  asset_type: AssetType;
  language: Language;
  rules_run: string[];
  findings: Finding[];
  checklist: Record<string, boolean>;
  /** Carrier names found (L-05). Approval then also needs G4. */
  carriers: string[];
  needs_carrier_approval: boolean;
  /** L-14: copy asks Medicare Advantage members to switch. Cannot go live Jan 1–Mar 31. */
  ma_switch: boolean;
  /** L-09: which disclaimer matched ('generic' or an area key), null if none. */
  disclaimer: string | null;
};

// ── checklist (spec §7 "Recording checklist") ─────────────────────────────

export const CHECKLIST_LABEL: Record<string, string> = {
  real_agent: 'The real agent is on camera (no actor, no AI avatar).',
  real_voice: 'It is his real voice (no AI voice).',
  no_card_logos: 'No Medicare card, CMS, HHS or government logo anywhere in frame or in the image.',
  caption_size: 'Captions are large (48px or more at full size).',
  cta_public: `The call to action is the public number ${advisor.phone} or "request a callback".`,
  end_card_disclaimer: 'The end card shows the disclaimer exactly as entered below.',
  language_match: 'The spoken and written language matches the language picked above.',
  native_review: 'A fluent person reviewed the Georgian or Russian (Erekle for Georgian, a named reviewer for Russian).',
};

export function checklistFor(assetType: AssetType, language: Language): string[] {
  const items: string[] = [];
  if (assetType === 'video' || assetType === 'script') {
    items.push('real_agent', 'real_voice', 'no_card_logos', 'caption_size', 'cta_public', 'end_card_disclaimer');
  } else if (assetType === 'image' || assetType === 'post') {
    items.push('no_card_logos', 'cta_public');
  } else {
    items.push('cta_public');
  }
  items.push('language_match');
  if (language !== 'en') items.push('native_review');
  return items;
}

/** Types that must carry the TPMO disclaimer (L-09). SMS: warning only. */
const NEEDS_DISCLAIMER: ReadonlySet<AssetType> = new Set(['video', 'image', 'page', 'post', 'email_template', 'script']);

// ── text helpers ──────────────────────────────────────────────────────────

/** Curly quotes → straight, all whitespace → one space. */
export function normalize(s: string): string {
  return s
    .replace(/[\u2018\u2019\u02BC]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function excerptAt(text: string, index: number, length: number): string {
  const start = Math.max(0, index - 30);
  const end = Math.min(text.length, index + length + 30);
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

function firstMatch(text: string, re: RegExp): RegExpExecArray | null {
  const r = new RegExp(re.source, re.flags.replace('g', ''));
  return r.exec(text);
}

/** Sentences, roughly (enough to keep a citation with its number). */
function sentences(text: string): string[] {
  return text.split(/(?<=[.!?])\s+|\n+/).filter((s) => s.trim() !== '');
}

// ── the disclaimer strings (L-09), from the one place counts are entered ──

const CMS_LEAD = 'We do not offer every plan available in your area.';
const CMS_TAIL = 'Please contact Medicare.gov or 1-800-MEDICARE to get information on all of your options.';

/** Every exact disclaimer an asset may carry today: one per counted area, plus the generic one. */
export function acceptedDisclaimers(): { key: string; text: string }[] {
  const out: { key: string; text: string }[] = [];
  for (const key of Object.keys(TPMO_AREAS) as TpmoAreaKey[]) {
    const c = tpmoCountsByArea[key];
    if (!c) continue;
    const counted = (scope: string) =>
      `${CMS_LEAD} Currently we represent ${c.organizationCount} organizations which offer ${c.productCount} products in ${scope}. ${CMS_TAIL}`;
    out.push({ key, text: counted('your area') });
    // A page or ad about a place with no count of its own uses the Bergen
    // figures and says so (CLAUDE.md fallback rule).
    out.push({ key: `${key}:fallback`, text: counted(TPMO_FALLBACK_SCOPE) });
  }
  out.push({ key: 'generic', text: TPMO_GENERIC_EN });
  return out;
}

// ── rule data ─────────────────────────────────────────────────────────────

const FREE_NEAR = /^(plans?|premiums?|benefits?|dental|vision|hearing|coverage|cards?|giveback|money|grocer(y|ies)|otc)$/i;

const SUPERLATIVES: [RegExp, string][] = [
  [/\bbest (medicare )?(plans?|broker|agent|advisor|coverage|option|choice|deal|rates?)\b/i, 'a "best" claim'],
  [/(?:^|[\s("'])#\s?1\b|\bnumber one\b|\bno\. 1\b/i, 'a "#1" claim'],
  [/\btop[- ]rated\b/i, 'a "top-rated" claim'],
  [/\bcheapest\b/i, 'a "cheapest" claim'],
  [/\blowest (price|premium|cost|rate)s?\b/i, 'a "lowest" claim'],
  [/\bguarantee(d|s)?\b/i, 'a guarantee'],
  [/\byou (qualify|may qualify|could qualify)\b/i, '"you qualify" (eligibility before a licensed review)'],
  [/\byou('re| are) (eligible|approved|pre-?approved)\b/i, 'eligibility or approval before a licensed review'],
  [/\bpre-?approved\b/i, 'eligibility or approval before a licensed review'],
  [/\$\s?0\s*(premium|plans?|a month|per month|monthly)\b/i, 'a $0 premium claim before a licensed review'],
  [/\bzero[- ](dollar|premium)\b/i, 'a $0 premium claim before a licensed review'],
  [/\b(you('ll| will)|we('ll| will)|i('ll| will)) save you\b|\byou('ll| will) save\b|\bsave you (money|\$)/i, 'a savings promise'],
];

const URGENCY = /\b(act now|act fast|last chance|don'?t miss out|expires today|limited time|hurry|before it'?s too late|ends tonight|only \d+ (days?|spots?) left)\b/i;

/** Window boundary dates that are rules every year (lib/enrollment-calendar.ts). */
const WINDOW_DATES = [
  /\boctober 15\b/i, /\boct\.? 15\b/i,
  /\bdecember 7\b/i, /\bdec\.? 7\b/i,
  /\bdecember 8\b/i,
  /\bjanuary 1\b/i, /\bjan\.? 1\b/i,
  /\bmarch 31\b/i, /\bmar\.? 31\b/i,
  /\b(february 28|february 29|end of february|last day of february)\b/i,
  /\bnovember 30\b/i,
];

const CITED_GOV = /\[src:\s*[^\]\s]*\.gov(\/[^\]]*)?\s*\]/i;

/** Distinctive names: any case. Common words: capitalised only. */
const CARRIERS_ANY_CASE = ['Aetna', 'Humana', 'UnitedHealthcare', 'United Healthcare', 'UHC', 'Wellpoint', 'Healthfirst',
  'MetroPlus', 'EmblemHealth', 'Emblem', 'Anthem', 'Cigna', 'Wellcare', 'Braven'];
const CARRIERS_CAPITALISED = ['Clover', 'Devoted', 'Horizon', 'Jefferson'];

const BENEFIT_WORD = /^(giveback|otc|food|grocer(y|ies)|dental|flex)$/i;
const BENEFIT_FRAMING_TRIGGER = /\b(giveback|give-back|dental|over-the-counter|otc|special needs plans?|snps?|d-snp|c-snp)\b/i;
export const BENEFIT_FRAMING = 'may be available depending on plan and eligibility';

const GOVERNMENT: RegExp[] = [
  /\bmedicare (hotline|center|department|office|helpline|benefits? (update|department|center))\b/i,
  /\bofficial medicare\b/i,
  /\bgovernment program update\b/i,
  /\bcms[- ]approved\b/i,
  /\bmedicare[- ]approved (agent|broker|advisor|plans? (for you|available))\b/i,
  /\b(sent|endorsed|authori[sz]ed) by medicare\b/i,
  /\bon behalf of (medicare|cms|the government)\b/i,
  /\bmedicare (is|has) (calling|contacting|notifying)\b/i,
];

const REVIEW: RegExp[] = [
  /\bgift card for (a|your) review\b/i,
  /\breview and (get|receive|win)\b/i,
  /\bin exchange for (a|your) review\b/i,
  /\bleave (us )?a (5-star |five-star )?review (and|to) (get|receive|win|enter)\b/i,
  /\b(5|five)[- ]star reviews?\b/i,
];

const HEALTH_FIELD = /(condition|medication|medicine|prescription|diagnos|illness|disease|health\s*history|date[\s_-]*of[\s_-]*birth|\bdob\b|birth[\s_-]*date|birthday|\bssn\b|social[\s_-]*security|medicare[\s_-]*(number|id|card)|\bmbi\b|bank|routing|account[\s_-]*number)/i;
const HEALTH_ASK = /\b(what|which|list|enter|tell (us|me)|share|type)\b[^.?!\n]{0,40}\b(medications?|prescriptions?|conditions?|diagnos[ie]s|health history|date of birth|social security( number)?|medicare (number|id))\b/i;

const SHIP: RegExp[] = [/\bSHIP\b/, /\bstate health insurance assistance\b/i, /\bHIICAP\b/i, /\bPA MEDI\b/i, /\bAPPRISE\b/];

const MA_SWITCH: RegExp[] = [
  /\b(switch(es|ing|ed)?|chang(e|es|ing|ed)|leav(e|es|ing)|drop(s|ping)?|get(ting)? out of|mov(e|es|ing) from|replac(e|es|ing))\b[^.?!\n]{0,40}\b(medicare advantage|advantage plan|ma plan|your (current )?plan)\b/i,
  /\b(unhappy|not happy|stuck|frustrated|disappointed) with your (medicare advantage|advantage|current|new|medicare)? ?plan\b/i,
  /\bmedicare advantage open enrollment\b/i,
  /\bsecond chance to (switch|change)\b/i,
];

const PHONE = /(?<![\d-])(?:\+?1[\s.-]?)?\(?\b(\d{3})\)?[\s.-]?(\d{3})[\s.-]?(\d{4})\b/g;

function digitsOf(s: string): string {
  const d = s.replace(/\D/g, '');
  return d.length === 11 && d.startsWith('1') ? d.slice(1) : d;
}
const ALLOWED_PHONES = new Set([
  digitsOf(advisor.phone),
  digitsOf(compliance.medicareTty),
  '8006334227', // 1-800-MEDICARE in digits (only inside the disclaimer)
]);

/** Within `n` words of a word matching `near`. */
function wordNear(text: string, target: RegExp, near: RegExp, n: number): string | null {
  const words = text.split(/[^A-Za-z0-9$'-]+/).filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    if (!target.test(words[i])) continue;
    for (let j = Math.max(0, i - n); j <= Math.min(words.length - 1, i + n); j++) {
      if (j !== i && near.test(words[j].replace(/'s$/i, ''))) {
        return words.slice(Math.max(0, i - n), Math.min(words.length, i + n + 1)).join(' ');
      }
    }
  }
  return null;
}

/** Eastern-time month (1–12) and day. */
function etMonthDay(d: Date): { m: number; day: number } {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'numeric', day: 'numeric' }).formatToParts(d);
  return { m: Number(p.find((x) => x.type === 'month')?.value), day: Number(p.find((x) => x.type === 'day')?.value) };
}
/** Jan 1 – Mar 31 in Eastern time (Medicare Advantage Open Enrollment Period). */
export function inMaOep(d: Date): boolean {
  return etMonthDay(d).m <= 3;
}

// ── the linter ────────────────────────────────────────────────────────────

export const RULES = ['L-01', 'L-02', 'L-03', 'L-04', 'L-05', 'L-06', 'L-07', 'L-08', 'L-09', 'L-10', 'L-11', 'L-12',
  'L-13', 'L-14', 'CHECKLIST'] as const;

export function lintCreative(input: LintInput): LintResult {
  const now = input.now ?? new Date();
  const findings: Finding[] = [];
  const fail = (rule: string, message: string, excerpt?: string) => findings.push({ rule, severity: 'fail', message, excerpt });
  const warn = (rule: string, message: string, excerpt?: string) => findings.push({ rule, severity: 'warn', message, excerpt });

  const c = input.content;
  const captions = (c.captions ?? []).map((x) => normalize(x)).filter(Boolean);
  const copy = normalize(c.copy ?? '');
  const endCard = normalize(c.endCard ?? '');
  const formHtml = c.formHtml ?? '';
  const all = [copy, ...captions, endCard].filter(Boolean).join('\n');
  const allFlat = normalize(all);

  // The disclaimer itself is exempt from the word rules (it names Medicare,
  // 1-800-MEDICARE and "plan" by design). Cut it out before scanning.
  const accepted = acceptedDisclaimers();
  const matched = accepted.find((d) => allFlat.includes(d.text));
  const scan = (matched ? all.split(matched.text).join(' ') : all).split(TPMO_PREFIX_EN).join(' ');

  if (allFlat === '') fail('L-09', 'There is no text to check. Paste the script, ad text or page copy.');

  // L-01
  {
    const hit = wordNear(scan, /^free$/i, FREE_NEAR, 6);
    if (hit) fail('L-01', '"Free" next to a plan, premium or benefit word. "Free" may describe only Erekle\'s own help; for plans say "no premium" and only after a licensed review. Or write "No cost for my help."', hit);
  }
  // L-02
  for (const [re, what] of SUPERLATIVES) {
    const m = firstMatch(scan, re);
    if (m) fail('L-02', `Remove ${what}. No superlatives, guarantees, savings or eligibility claims.`, excerptAt(scan, m.index, m[0].length));
  }
  // L-03
  for (const s of sentences(scan)) {
    const m = firstMatch(s, URGENCY);
    if (!m) continue;
    if (WINDOW_DATES.some((d) => d.test(s))) {
      warn('L-03', 'Deadline words are tied to a real enrollment-window date. Allowed, but keep the tone calm.', s.slice(0, 160));
    } else {
      fail('L-03', 'Pressure words without a real enrollment-window date. No urgency tactics; name the window instead ("Open Enrollment ends December 7").', s.slice(0, 160));
    }
  }
  // L-04
  for (const s of sentences(scan)) {
    if (/\$\s?\d|\d\s?%/.test(s) && !CITED_GOV.test(s)) {
      fail('L-04', 'A dollar amount or percent with no source. Add the official source in the same sentence as [src: medicare.gov/…], or remove the number.', s.slice(0, 160));
    }
  }
  // L-05
  const carriers = new Set<string>();
  for (const name of CARRIERS_ANY_CASE) if (new RegExp(`\\b${escapeRe(name)}\\b`, 'i').test(scan)) carriers.add(name);
  for (const name of CARRIERS_CAPITALISED) if (new RegExp(`\\b${escapeRe(name)}\\b`).test(scan)) carriers.add(name);
  const carrierOk = input.carrierApproval === 'APPROVED' && !!input.carrierApprovalId?.trim();
  if (carriers.size > 0 && !carrierOk) {
    fail('L-05', `Insurance company name${carriers.size > 1 ? 's' : ''} (${[...carriers].join(', ')}). Remove, or get the carrier's written approval and enter its approval ID. (If it is the ordinary word, rephrase so it is not capitalised.)`);
  }
  // L-06
  {
    const hit = wordNear(scan, /^\$\d[\d,]*(\.\d+)?$/, BENEFIT_WORD, 8);
    if (hit && !carrierOk) fail('L-06', 'A dollar amount next to a benefit (giveback, OTC, food, dental, flex card). Needs carrier approval with an ID.', hit);
  }
  // L-07
  {
    const m = firstMatch(scan, BENEFIT_FRAMING_TRIGGER);
    if (m && !normalize(scan).toLowerCase().includes(BENEFIT_FRAMING)) {
      fail('L-07', `Mentions a plan benefit or SNP. Add the sentence: "${BENEFIT_FRAMING[0].toUpperCase()}${BENEFIT_FRAMING.slice(1)}."`, excerptAt(scan, m.index, m[0].length));
    }
  }
  // L-08
  for (const re of GOVERNMENT) {
    const m = firstMatch(scan, re);
    if (m) fail('L-08', 'Sounds like Medicare or the government. Never imply Medicare affiliation, endorsement or being sent by Medicare.', excerptAt(scan, m.index, m[0].length));
  }
  const badTags = (input.imageTags ?? []).filter((t) => (IMAGE_TAGS as readonly string[]).includes(t));
  if (badTags.length) fail('L-08', `The image shows ${badTags.join(', ').replace(/_/g, ' ')}. No Medicare card or government logos.`);
  // L-09
  if (input.language !== 'en') {
    fail('L-09', 'Georgian and Russian assets need the disclaimer in that language AND in English. The Georgian/Russian disclaimer wording is not approved yet (PR-19), so these cannot pass until it is.');
  }
  if (NEEDS_DISCLAIMER.has(input.assetType)) {
    if (!matched) {
      const partial = allFlat.includes(CMS_LEAD) || allFlat.includes(CMS_TAIL);
      fail('L-09', partial
        ? 'The disclaimer is there but not word for word, or the numbers are not today\'s count. Copy it exactly from the box below the form.'
        : 'The TPMO disclaimer is missing. Put it on the end card (video) or at the bottom (page, email, post), word for word.');
    } else if (matched.key === 'generic' && accepted.length > 1) {
      warn('L-09', 'This is the disclaimer without counts. The counted version is the default; use this one only where no count applies.');
    } else if (!allFlat.includes(TPMO_PREFIX_EN)) {
      warn('L-09', 'Consider adding the sentence that Aegis Sage is not connected with the government or Medicare (as on the website).');
    }
  } else if (input.assetType === 'sms_template' && !matched) {
    warn('L-09', 'Text message without the disclaimer. Fine for a reply to someone who asked; not for a marketing text.');
  }
  // L-10
  for (const m of scan.matchAll(PHONE)) {
    if (!ALLOWED_PHONES.has(digitsOf(m[0]))) {
      fail('L-10', `A phone number other than the public line ${advisor.phone}. The recorded sales line is never published.`, m[0]);
    }
  }
  // L-11
  for (const re of REVIEW) {
    const m = firstMatch(scan, re);
    if (m) fail('L-11', 'Review incentive or review claim. No rewards for reviews and no star-review claims.', excerptAt(scan, m.index, m[0].length));
  }
  // L-12
  if (/<textarea\b/i.test(formHtml) || /<textarea\b/i.test(c.copy ?? '')) {
    fail('L-12', 'A free-text box. Lead forms have no free-text box (C-06).');
  }
  for (const tag of `${formHtml}\n${c.copy ?? ''}`.match(/<(input|select|label)\b[^>]*>([^<]{0,80})?/gi) ?? []) {
    if (HEALTH_FIELD.test(tag)) fail('L-12', 'A form field for health, birth date, Social Security, Medicare number or bank details. Never collect these.', tag.slice(0, 120));
  }
  {
    const m = firstMatch(scan, HEALTH_ASK);
    if (m) fail('L-12', 'Asks for health or identity details. Never ask for conditions, medications, birth date, SSN or Medicare number.', excerptAt(scan, m.index, m[0].length));
  }
  // L-13
  for (const re of SHIP) {
    const m = firstMatch(scan, re);
    if (m) fail('L-13', 'Mentions SHIP. The CY2027 rule removed the SHIP referral; do not add it back.', excerptAt(scan, m.index, m[0].length));
  }
  // L-14
  let maSwitch = false;
  for (const re of MA_SWITCH) {
    const m = firstMatch(scan, re);
    if (!m) continue;
    maSwitch = true;
    const ex = excerptAt(scan, m.index, m[0].length);
    if (inMaOep(now)) fail('L-14', 'Asks Medicare Advantage members to switch. Decision of Dec 20 2026: no such targeting from January 1 to March 31.', ex);
    else warn('L-14', 'Asks people to switch plans. It cannot go live from January 1 to March 31 (Dec 20 2026 decision).', ex);
    break;
  }

  // CHECKLIST
  const required = checklistFor(input.assetType, input.language);
  const checklist: Record<string, boolean> = {};
  for (const k of required) checklist[k] = input.checklist?.[k] === true;
  const missing = required.filter((k) => !checklist[k]);
  if (missing.length) fail('CHECKLIST', `Checklist not complete: ${missing.map((k) => CHECKLIST_LABEL[k]).join(' ')}`);
  if (input.assetType === 'video' || input.assetType === 'image' || input.assetType === 'post' || input.assetType === 'script') {
    const long = captions.filter((x) => x.split(' ').length > 7);
    if (long.length) fail('CHECKLIST', 'Captions must be 7 words or fewer per line.', long[0].slice(0, 120));
  }

  return {
    pass: !findings.some((f) => f.severity === 'fail'),
    version: LINT_VERSION,
    linted_at: now.toISOString(),
    asset_type: input.assetType,
    language: input.language,
    rules_run: [...RULES],
    findings,
    checklist,
    carriers: [...carriers],
    needs_carrier_approval: carriers.size > 0,
    ma_switch: maSwitch,
    disclaimer: matched ? matched.key : null,
  };
}

export const RULE_TITLE: Record<string, string> = {
  'L-01': '"Free" used for a plan or benefit',
  'L-02': 'Superlatives, guarantees, eligibility',
  'L-03': 'Pressure or urgency',
  'L-04': 'Numbers without an official source',
  'L-05': 'Insurance company names',
  'L-06': 'Benefit dollar amounts',
  'L-07': 'Benefit framing sentence',
  'L-08': 'Sounds like Medicare or the government',
  'L-09': 'TPMO disclaimer',
  'L-10': 'Phone numbers',
  'L-11': 'Reviews',
  'L-12': 'Health or identity details',
  'L-13': 'SHIP',
  'L-14': 'Switching Medicare Advantage plans',
  CHECKLIST: 'Recording and upload checklist',
};
