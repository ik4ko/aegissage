import { advisor } from '../site';
import type { LeadScore } from '../lead-score';

/**
 * Push alert to Erekle's phone when a lead comes in (ntfy, no cost).
 *
 * Why: the email alert alone was missed. On Dec 30 2026 an "[A] URGENT" email
 * sat unread for a day.
 *
 * ntfy.sh is a public relay and a topic name is its only lock, so the message
 * is MASKED: grade, first three ZIP digits, how the person wants to be
 * reached, and the form they used. Never the name, phone, email, full ZIP,
 * message, topic or any quiz answer. The details stay in the alert email,
 * which the tap opens.
 *
 * Internal alert to the advisor only. It must never be used to message the
 * person who filled in the form.
 *
 * Env: NTFY_TOPIC (long and random). Unset = skipped, everything else works.
 */

export const REMINDER_DELAY = '10m';

export type PushLead = {
  score?: LeadScore;
  zip?: string | null;
  preferredContact: string;
  source: string;
};

export type PushMessage = {
  title: string;
  body: string;
  priority: 3 | 5;
  tags: string;
  /** ntfy holds the message this long before delivering it. */
  delay?: string;
};

export type PushResult = { status: 'sent' | 'skipped' | 'failed'; detail?: string };

const INBOX_URL = `https://mail.google.com/mail/?authuser=${advisor.email}#inbox`;

/** Only these exact words may appear, so nothing typed by a visitor can. */
const CONTACT_WORDS: Readonly<Record<string, string>> = {
  phone: 'wants a call',
  text: 'wants a text',
  email: 'wants an email',
};

/** The first alert, plus one reminder ten minutes later for an A lead. */
export function pushMessages(lead: PushLead): PushMessage[] {
  const urgent = lead.score === 'A';
  const parts = [
    lead.score ? `Grade ${lead.score}` : null,
    CONTACT_WORDS[lead.preferredContact] ?? null,
    /^\d{5}$/.test(lead.zip ?? '') ? `ZIP ${lead.zip!.slice(0, 3)}xx` : null,
    lead.source === 'booking-interstitial' ? 'booking page' : 'website form',
  ].filter(Boolean);
  const summary = parts.join(', ');

  const first: PushMessage = {
    title: urgent ? 'URGENT website lead' : 'New website lead',
    body: `${summary}. Tap for the name and number.`,
    priority: urgent ? 5 : 3,
    tags: urgent ? 'rotating_light' : 'telephone_receiver',
  };
  if (!urgent) return [first];
  return [
    first,
    {
      ...first,
      title: 'Did you call this lead?',
      body: `${summary}. Came in 10 minutes ago. Ignore this if you already called.`,
      delay: REMINDER_DELAY,
    },
  ];
}

/** Anyone who knows the topic can read the pushes, so a short one is refused. */
export function validTopic(topic: string | undefined): topic is string {
  return typeof topic === 'string' && /^[A-Za-z0-9_-]{20,64}$/.test(topic);
}

/** Never throws: a push failure must not affect the form or the email alert. */
export async function sendLeadPush(
  lead: PushLead,
  topic: string | undefined = process.env.NTFY_TOPIC?.trim(),
  fetchImpl: typeof fetch = fetch,
): Promise<PushResult> {
  if (!validTopic(topic)) return { status: 'skipped', detail: 'NTFY_TOPIC not set or too short' };
  try {
    const responses = await Promise.all(
      pushMessages(lead).map((msg) =>
        fetchImpl(`https://ntfy.sh/${topic}`, {
          method: 'POST',
          headers: {
            Title: msg.title,
            Priority: String(msg.priority),
            Tags: msg.tags,
            Click: INBOX_URL,
            'Content-Type': 'text/plain; charset=utf-8',
            ...(msg.delay ? { Delay: msg.delay } : {}),
          },
          body: msg.body,
          signal: AbortSignal.timeout(5000),
        }),
      ),
    );
    const bad = responses.find((res) => !res.ok);
    return bad ? { status: 'failed', detail: `ntfy responded ${bad.status}` } : { status: 'sent' };
  } catch (err) {
    return { status: 'failed', detail: err instanceof Error ? err.message : 'unknown error' };
  }
}
