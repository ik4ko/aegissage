import 'server-only';

import { Resend } from 'resend';
import { advisor, site } from '@/lib/site';
import { sendContactAlert } from '@/lib/notify/send-contact-alert';
import type { ContactPayload } from '@/lib/validations/contact';
import type { LeadScore } from '@/lib/lead-score';
import { getServerSupabase } from '@/lib/supabase/server';
import { CURRENT_AUTO_ACK, autoAckSha256, renderAutoAck } from './auto-ack';
import {
  runRouter,
  sendNtfy,
  validNtfyTopic,
  type RouterAction,
  type RouterDueRow,
  type RouterLead,
  type RouterSummary,
  type SendResult,
} from './router';

/**
 * Wires lib/lp/router.ts to Supabase (service role, lp functions only),
 * ntfy and Resend. Called right after a lead is stored (/api/intake, in
 * `after()`), and every minute by the pg_cron backstop through
 * /api/internal/router.
 *
 * Env:
 *   NTFY_TOPIC (long random, required for pushes), NTFY_URL (default
 *   https://ntfy.sh), NTFY_TOKEN (optional, for a protected topic)
 *   RESEND_API_KEY, NOTIFY_EMAIL_TO, NOTIFY_EMAIL_FROM: agent email + auto-reply
 */

const NEED_TEXT: Record<string, string> = {
  new_to_medicare: 'New to Medicare',
  review_current_plan: 'Review current coverage',
  plan_ending: 'Plan ending',
  help_with_costs: 'Help with costs',
  other: 'Other',
};

/** Erekle's own inbox, same format as /api/contact (internal; no lead consent needed). */
function agentPayload(lead: RouterLead): ContactPayload {
  const ch = lead.channels;
  const flags = [
    lead.is_test ? 'TEST' : null,
    lead.duplicate_of ? 'DUPLICATE' : null,
    lead.fraud_score >= 50 ? `FRAUD-SCORE-${lead.fraud_score}` : null,
    lead.geo_in_scope ? null : 'OUT-OF-AREA',
  ].filter(Boolean);
  return {
    name: lead.full_name ?? '(no name given)',
    email: lead.email ?? undefined,
    phone: lead.phone ?? undefined,
    zip: lead.zip,
    topic: undefined,
    preferredContact: ch.includes('call') ? 'phone' : ch.includes('text') ? 'text' : 'email',
    source: `lp-intake:${lead.need_category}${lead.turning_65 ? ':turning-65' : ''}${flags.length ? `:${flags.join(':')}` : ''}`,
    consent: true,
    partsAB: lead.part_ab === 'yes' ? 'yes' : lead.part_ab === 'no' ? 'no' : 'not-sure',
    foundVia: undefined,
    consentSms: ch.includes('text'),
    consentMarketing: false,
    context: {
      need: NEED_TEXT[lead.need_category] ?? lead.need_category,
      allowed: ch.join(', ') || 'none',
      found_via: lead.self_reported_source ?? '-',
      lead: new URL(`/admin/lead/${lead.id}`, site.url).toString(),
    },
  };
}

async function sendAgentEmail(lead: RouterLead): Promise<SendResult> {
  const results = await sendContactAlert(agentPayload(lead), (lead.grade ?? undefined) as LeadScore | undefined);
  const email = results.find((r) => r.channel === 'email');
  if (email?.status === 'sent') return { status: 'sent', provider: 'resend', messageId: email.providerMessageId };
  return { status: 'failed', provider: 'resend', detail: email?.detail ?? 'no email result' };
}

/** Test leads are answered only at Aegis Sage's own domain, so a test never emails a stranger. */
function ackRecipientOk(lead: RouterLead): boolean {
  if (!lead.email) return false;
  if (!lead.is_test) return true;
  return lead.email.toLowerCase().endsWith(`@${site.domain}`);
}

async function sendAutoAck(lead: RouterLead, now: Date): Promise<SendResult> {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) return { status: 'skipped', provider: 'resend', detail: 'RESEND_API_KEY not set' };
  if (!ackRecipientOk(lead)) return { status: 'failed', provider: 'resend', detail: 'test lead outside the site domain' };
  const msg = renderAutoAck(
    { full_name: lead.full_name, channels: lead.channels, staffed_now: lead.staffed_now, callback_at: lead.callback_at },
    now,
  );
  try {
    const { data, error } = await new Resend(apiKey).emails.send({
      from: process.env.NOTIFY_EMAIL_FROM ?? `${site.name} <notifications@${site.domain}>`,
      to: [lead.email!],
      replyTo: advisor.email,
      subject: msg.subject,
      text: msg.text,
    });
    if (error) return { status: 'failed', provider: 'resend', detail: error.message };
    return { status: 'sent', provider: 'resend', messageId: data?.id };
  } catch (err) {
    return { status: 'failed', provider: 'resend', detail: err instanceof Error ? err.message : 'unknown error' };
  }
}

export async function routeLeads(leadId: string | null = null): Promise<RouterSummary | { configured: false }> {
  const supabase = getServerSupabase();
  if (!supabase) return { configured: false };
  const lp = () => supabase.schema('lp');
  const emailReady = Boolean(process.env.RESEND_API_KEY);

  return runRouter(
    {
      now: () => new Date(),
      expireClaims: async () => {
        const { data, error } = await lp().rpc('router_expire_claims', {});
        if (error) throw new Error(error.message);
        return Number(data ?? 0);
      },
      due: async (id, ackSha) => {
        const { data, error } = await lp().rpc('router_due', { p_lead: id, p_ack_sha: ackSha });
        if (error) throw new Error(`router_due: ${error.message}`);
        return (data ?? []) as RouterDueRow[];
      },
      claim: async (action: RouterAction, id: string) => {
        const { data, error } = await lp().rpc('router_claim', { p_action: action, p_lead: id });
        if (error) throw new Error(`router_claim: ${error.message}`);
        return data as { claimed: boolean; allowed?: boolean; gate?: { reason?: string } };
      },
      record: async (action, id, outcome, provider, messageId, templateId) => {
        const { error } = await lp().rpc('router_record', {
          p_action: action,
          p_lead: id,
          p_outcome: outcome,
          p_provider: provider,
          p_provider_message_id: messageId ?? null,
          p_template_id: templateId ?? null,
        });
        if (error) throw new Error(`router_record: ${error.message}`);
      },
      configured: {
        agent_email: emailReady && Boolean(process.env.NOTIFY_EMAIL_TO),
        push_1: validNtfyTopic(process.env.NTFY_TOPIC),
        push_2: validNtfyTopic(process.env.NTFY_TOPIC),
        auto_ack: emailReady,
      },
      ackSha: autoAckSha256(),
      ackTemplateId: CURRENT_AUTO_ACK.id,
      sendPush: (msg) =>
        sendNtfy(msg, { url: process.env.NTFY_URL, topic: process.env.NTFY_TOPIC, token: process.env.NTFY_TOKEN }),
      sendAgentEmail,
      sendAutoAck,
      log: (line) => console.warn(line),
    },
    leadId,
  );
}
