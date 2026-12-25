/**
 * Lead pipeline PR-06: the auto-reply email (spec §6 `t_ack`).
 *
 * This is the ONLY message the system sends to a person without Erekle
 * pressing a button (G5 exempts it). So:
 *
 *  1. It goes only to someone who ticked the email box (can_contact() checks
 *     consent, revocation and suppression at send time).
 *  2. It is OFF until Erekle approves this exact template at
 *     /admin/auto-reply. The approval stores `autoAckSha256()`; any edit here
 *     changes the hash and the router stops sending until he approves again.
 *     Never edit an approved template in place: add a new id.
 *  3. It says only that the request arrived and when he will reach out. No
 *     plan, premium or benefit talk, no "free", no "you qualify", no urgency,
 *     no carrier name, and only the public phone number.
 *  4. It carries the TPMO disclaimer. An email is not about one place, so it
 *     follows the site's fallback rule: Bergen figures, "in Bergen County, NJ".
 *
 * Pure module (no server-only): scripts/test-lp-router.mjs loads it.
 */
import { createHash } from 'node:crypto';
import { TPMO_FALLBACK_SCOPE, advisor, contactHrefs, site } from '../site';
import { tpmoAreasFor } from '../tpmo';
import { renderTpmoDisclaimerText } from './tpmo-config';

export type AutoAckTemplate = {
  id: string;
  subject: string;
  /** Placeholders: {greeting} {next_step} {booking_url} {phone} {email} {disclaimer} */
  body: string;
};

export const AUTO_ACK_TEMPLATE_EN: AutoAckTemplate = {
  id: 'ack-en-v1',
  subject: 'I got your request – Erekle Niniashvili, Aegis Sage',
  body: [
    '{greeting}',
    '',
    'This is Erekle Niniashvili, a licensed insurance broker with Aegis Sage. Your request from aegissage.com reached me.',
    '',
    '{next_step}',
    '',
    'If you would rather pick a time yourself, you can choose one here: {booking_url}',
    '',
    'You can also call me at {phone}.',
    '',
    'If you did not send this request, or you do not want emails from me, reply "stop" and I will not email you again.',
    '',
    'Erekle Niniashvili',
    'Licensed insurance broker, Aegis Sage',
    '{phone} · {email}',
    '',
    '{disclaimer}',
  ].join('\n'),
};

export const CURRENT_AUTO_ACK = AUTO_ACK_TEMPLATE_EN;

export function autoAckSha256(t: AutoAckTemplate = CURRENT_AUTO_ACK): string {
  return createHash('sha256').update(JSON.stringify({ id: t.id, subject: t.subject, body: t.body }), 'utf8').digest('hex');
}

/** The disclaimer an email carries: Bergen figures, named "in Bergen County, NJ" (CLAUDE.md fallback rule). */
export function autoAckDisclaimer(): string {
  const [fallback] = tpmoAreasFor(null);
  return renderTpmoDisclaimerText(fallback ? [{ ...fallback, scope: TPMO_FALLBACK_SCOPE }] : []);
}

export type AutoAckLead = {
  full_name: string | null;
  channels: string[];
  staffed_now: boolean;
  callback_at: string | null;
};

const TZ = 'America/New_York';

function dayKey(d: Date): string {
  return d.toLocaleDateString('en-CA', { timeZone: TZ });
}

/** "today", "tomorrow morning" or "Monday morning", from the next staffed opening. */
export function callbackWhen(lead: Pick<AutoAckLead, 'staffed_now' | 'callback_at'>, now: Date): string | null {
  if (lead.staffed_now) return 'today';
  if (!lead.callback_at) return null;
  const at = new Date(lead.callback_at);
  if (Number.isNaN(at.getTime())) return null;
  if (dayKey(at) === dayKey(now)) return 'later this morning';
  const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  if (dayKey(at) === dayKey(tomorrow)) return 'tomorrow morning';
  return `${at.toLocaleDateString('en-US', { timeZone: TZ, weekday: 'long' })} morning`;
}

/** First word of the name, letters only; anything odd falls back to a plain "Hello,". */
export function greeting(fullName: string | null): string {
  const first = (fullName ?? '').trim().split(/\s+/)[0] ?? '';
  return /^[\p{L}][\p{L}'-]{0,40}$/u.test(first) ? `Hello ${first},` : 'Hello,';
}

export function nextStep(lead: AutoAckLead, now: Date): string {
  const when = callbackWhen(lead, now);
  if (lead.channels.includes('call')) {
    if (when === 'today') return `I will call you from ${advisor.phone} as soon as I can today.`;
    if (when) return `My office is closed right now. I will call you from ${advisor.phone} ${when}.`;
    return `I will call you from ${advisor.phone} as soon as I can.`;
  }
  if (when === 'today') return 'I will reply to you by email today.';
  if (when) return `My office is closed right now. I will reply to you by email ${when}.`;
  return 'I will reply to you by email as soon as I can.';
}

export function renderAutoAck(lead: AutoAckLead, now: Date, t: AutoAckTemplate = CURRENT_AUTO_ACK) {
  const vars: Record<string, string> = {
    greeting: greeting(lead.full_name),
    next_step: nextStep(lead, now),
    booking_url: new URL(contactHrefs.booking, site.url).toString(),
    phone: advisor.phone,
    email: advisor.email,
    disclaimer: autoAckDisclaimer(),
  };
  const text = t.body.replace(/\{([a-z_]+)\}/g, (m, k: string) => vars[k] ?? m);
  return { templateId: t.id, subject: t.subject, text };
}
