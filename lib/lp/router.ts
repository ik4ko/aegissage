/**
 * Lead pipeline PR-06: router / speed-to-lead (spec §6).
 *
 * The database decides WHAT is due (lp.router_due) and WHETHER a send is
 * allowed (lp.router_claim → lp.can_contact). This module only carries out
 * the sends and reports back (lp.router_record). It never decides consent.
 *
 *   for each due row:
 *     claim  → refused?  the DB already recorded it as 'blocked'; send nothing
 *            → allowed?  send, then record 'sent' or 'failed'
 *
 * Actions
 *   agent_email  "[A] URGENT" email to Erekle's own inbox (existing format)
 *   push_1       ntfy push to Erekle's phone: grade · ZIP3 · need · age.
 *                No name, phone, email or ZIP5 ever goes to ntfy.
 *   push_2       repeat push for an A lead with no call after 3 minutes
 *   auto_ack     the approved auto-reply to a lead who ticked email
 *
 * Pure module with injected senders, so scripts/test-lp-router.mjs can run
 * the whole loop without a network. lib/lp/router-run.ts wires the real ones.
 */
import { site } from '../site';

export type RouterAction = 'agent_email' | 'push_1' | 'push_2' | 'auto_ack';

export type RouterLead = {
  id: string;
  created_at: string;
  grade: 'A' | 'B' | 'C' | null;
  zip: string;
  state: string | null;
  need_category: string;
  part_ab: string;
  turning_65: boolean;
  full_name: string | null;
  phone: string | null;
  email: string | null;
  channels: string[];
  language: string;
  source_channel: string;
  self_reported_source: string | null;
  is_test: boolean;
  fraud_score: number;
  duplicate_of: string | null;
  geo_in_scope: boolean;
  staffed_now: boolean;
  callback_at: string | null;
};

export type RouterDueRow = { action: RouterAction; lead_id: string; lead: RouterLead; template_id?: string };

export type SendResult = { status: 'sent' | 'failed' | 'skipped'; provider: string; messageId?: string; detail?: string };

export type RouterDeps = {
  now: () => Date;
  /** lp.router_expire_claims */
  expireClaims: () => Promise<number>;
  /** lp.router_due */
  due: (leadId: string | null, ackSha: string) => Promise<RouterDueRow[]>;
  /** lp.router_claim */
  claim: (action: RouterAction, leadId: string) => Promise<{ claimed: boolean; allowed?: boolean; reason?: string; gate?: { reason?: string } }>;
  /** lp.router_record */
  record: (action: RouterAction, leadId: string, outcome: 'sent' | 'failed', provider: string, messageId?: string, templateId?: string) => Promise<void>;
  /** Which senders are configured. An unconfigured action is skipped WITHOUT claiming, so it runs once configured. */
  configured: Record<RouterAction, boolean>;
  ackSha: string;
  ackTemplateId: string;
  sendPush: (msg: PushMessage) => Promise<SendResult>;
  sendAgentEmail: (lead: RouterLead) => Promise<SendResult>;
  sendAutoAck: (lead: RouterLead, now: Date) => Promise<SendResult>;
  log?: (line: string) => void;
};

export type RouterSummary = { due: number; sent: number; blocked: number; failed: number; skipped: number; busy: number };

const NEED_LABEL: Record<string, string> = {
  new_to_medicare: 'new_to_medicare',
  review_current_plan: 'review',
  plan_ending: 'plan_ending',
  help_with_costs: 'costs',
  other: 'other',
};

/** m:ss (or h:mm:ss) since the form was sent. */
export function ageLabel(createdAt: string, now: Date): string {
  const s = Math.max(0, Math.floor((now.getTime() - new Date(createdAt).getTime()) / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

export type PushMessage = {
  /** ASCII only (it travels in an HTTP header). */
  title: string;
  body: string;
  priority: 1 | 2 | 3 | 4 | 5;
  tags: string[];
  click: string;
};

/**
 * The push payload. ntfy.sh is a public relay, so the message carries only
 * grade, ZIP3, need and age (spec §1 trust boundary "ntfy (masked only)").
 * The tap opens /admin/lead/<id>, which needs the agent's signed-in session.
 */
export function pushMessage(lead: RouterLead, action: 'push_1' | 'push_2', now: Date): PushMessage {
  const grade = lead.grade ?? '-';
  const zip3 = /^[0-9]{5}$/.test(lead.zip) ? `${lead.zip.slice(0, 3)}xx` : 'xxxxx';
  const need = NEED_LABEL[lead.need_category] ?? 'other';
  const test = lead.is_test ? 'TEST · ' : '';
  return {
    title: `${lead.is_test ? 'TEST ' : ''}${action === 'push_2' ? 'Still waiting' : 'New lead'} ${grade}`,
    body: `${test}${grade} · ${zip3} · ${need} · ${ageLabel(lead.created_at, now)}`,
    priority: lead.grade === 'A' ? 5 : lead.grade === 'B' ? 4 : 3,
    tags: [lead.grade === 'A' ? 'rotating_light' : 'telephone_receiver'],
    click: new URL(`/admin/lead/${lead.id}`, site.url).toString(),
  };
}

export async function runRouter(deps: RouterDeps, leadId: string | null = null): Promise<RouterSummary> {
  const sum: RouterSummary = { due: 0, sent: 0, blocked: 0, failed: 0, skipped: 0, busy: 0 };
  const log = deps.log ?? (() => {});
  try {
    const expired = await deps.expireClaims();
    if (expired > 0) log(`[router] ${expired} stale auto-reply claim(s) recorded as failed`);
  } catch (err) {
    log(`[router] expire_claims failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  const rows = await deps.due(leadId, deps.ackSha);
  sum.due = rows.length;
  for (const row of rows) {
    if (!deps.configured[row.action]) {
      sum.skipped++;
      continue;
    }
    if (row.action === 'auto_ack' && row.template_id !== deps.ackTemplateId) {
      sum.skipped++;
      continue;
    }
    try {
      const c = await deps.claim(row.action, row.lead_id);
      if (!c.claimed) {
        sum.busy++;
        continue;
      }
      if (!c.allowed) {
        sum.blocked++;
        log(`[router] ${row.action} blocked for ${row.lead_id}: ${c.gate?.reason ?? 'not allowed'}`);
        continue;
      }
      const now = deps.now();
      const res =
        row.action === 'agent_email'
          ? await deps.sendAgentEmail(row.lead)
          : row.action === 'auto_ack'
            ? await deps.sendAutoAck(row.lead, now)
            : await deps.sendPush(pushMessage(row.lead, row.action, now));
      const outcome = res.status === 'sent' ? 'sent' : 'failed';
      await deps.record(row.action, row.lead_id, outcome, res.provider, res.messageId,
        row.action === 'auto_ack' ? deps.ackTemplateId : undefined);
      if (outcome === 'sent') sum.sent++;
      else {
        sum.failed++;
        log(`[router] ${row.action} failed for ${row.lead_id}: ${res.detail ?? res.status}`);
      }
    } catch (err) {
      sum.failed++;
      log(`[router] ${row.action} error for ${row.lead_id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return sum;
}

/** ntfy topic must be long and random: anyone who knows it can read the pushes. */
export function validNtfyTopic(topic: string | undefined): topic is string {
  return typeof topic === 'string' && /^[A-Za-z0-9_-]{20,64}$/.test(topic);
}

export async function sendNtfy(
  msg: PushMessage,
  env: { url?: string; topic?: string; token?: string },
  fetchImpl: typeof fetch = fetch,
): Promise<SendResult> {
  if (!validNtfyTopic(env.topic)) return { status: 'skipped', provider: 'ntfy', detail: 'NTFY_TOPIC not set or too short' };
  const base = (env.url || 'https://ntfy.sh').replace(/\/+$/, '');
  try {
    const res = await fetchImpl(`${base}/${env.topic}`, {
      method: 'POST',
      headers: {
        Title: msg.title,
        Priority: String(msg.priority),
        Tags: msg.tags.join(','),
        Click: msg.click,
        'Content-Type': 'text/plain; charset=utf-8',
        ...(env.token ? { Authorization: `Bearer ${env.token}` } : {}),
      },
      body: msg.body,
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return { status: 'failed', provider: 'ntfy', detail: `ntfy responded ${res.status}` };
    let id: string | undefined;
    try {
      id = ((await res.json()) as { id?: string }).id;
    } catch {
      id = undefined;
    }
    return { status: 'sent', provider: 'ntfy', messageId: id };
  } catch (err) {
    return { status: 'failed', provider: 'ntfy', detail: err instanceof Error ? err.message : 'unknown error' };
  }
}
