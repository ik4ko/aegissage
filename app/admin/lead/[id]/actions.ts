'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { requireAdmin } from '@/lib/lp/admin-auth';
import { errorCode, parseCallForm, parseEnrollmentForm, parseSoaForm, type Parsed } from '@/lib/lp/agent-forms';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type CallState = { ok: boolean; phone?: string; reason?: string; nonce?: string } | null;

/**
 * Step 7 (spec §6.2): the tap is written to contact_events with the
 * can_contact() result BEFORE the dialer opens. The database hands back the
 * phone number only when the call is allowed.
 */
export async function callLead(_prev: CallState, formData: FormData): Promise<CallState> {
  const { supabase } = await requireAdmin();
  const lead = String(formData.get('lead') ?? '');
  const tap = String(formData.get('tap') ?? '');
  if (!UUID.test(lead) || !UUID.test(tap)) return { ok: false, reason: 'no_lead', nonce: tap };
  const { data, error } = await supabase.schema('lp').rpc('agent_call_attempt', { p_lead: lead, p_tap_key: tap });
  revalidatePath(`/admin/lead/${lead}`);
  if (error) return { ok: false, reason: 'error', nonce: tap };
  const r = data as { allowed: boolean; reason: string; phone: string | null };
  return r.allowed && r.phone ? { ok: true, phone: r.phone, nonce: tap } : { ok: false, reason: r.reason, nonce: tap };
}

/** "Stop" from the person (on the phone, by email reply, wrong number). Append-only suppression. */
export async function stopContact(formData: FormData): Promise<void> {
  const { supabase } = await requireAdmin();
  const lead = String(formData.get('lead') ?? '');
  const channel = String(formData.get('channel') ?? '');
  const reason = String(formData.get('reason') ?? '');
  if (formData.get('confirm') !== 'on') redirect(`/admin/lead/${lead}?e=confirm`);
  if (!UUID.test(lead)) redirect('/admin/queue');
  const { error } = await supabase.schema('lp').rpc('agent_suppress', { p_lead: lead, p_channel: channel, p_reason: reason });
  redirect(`/admin/lead/${lead}?${error ? 'e=stop' : `ok=stopped-${channel}`}`);
}

// ── PR-07: quick forms after the call ─────────────────────────────────────
// Each form carries a fresh key from the page render, so sending it twice
// (double tap, reload) writes one row. The lp.agent_log_* functions check
// everything again; refusals come back as a code shown in plain words.

type Rpc = 'agent_log_call' | 'agent_log_soa' | 'agent_log_enrollment';

async function submitRecord(formData: FormData, parse: (f: FormData) => Parsed, rpc: Rpc, okCode: (r: Record<string, unknown>) => string) {
  const { supabase } = await requireAdmin();
  const lead = String(formData.get('lead') ?? '');
  if (!UUID.test(lead)) redirect('/admin/queue');
  const parsed = parse(formData);
  if (!parsed.ok) redirect(`/admin/lead/${lead}?fe=${parsed.code}#records`);
  const { data, error } = await supabase.schema('lp').rpc(rpc, { p: parsed.payload });
  revalidatePath(`/admin/lead/${lead}`);
  if (error) redirect(`/admin/lead/${lead}?fe=${errorCode(error.message)}#records`);
  redirect(`/admin/lead/${lead}?ok=${okCode((data ?? {}) as Record<string, unknown>)}#records`);
}

const firedQc = (r: Record<string, unknown>) => Array.isArray(r.events) && r.events.includes('qualified_call');

export async function logCall(formData: FormData): Promise<void> {
  await submitRecord(formData, parseCallForm, 'agent_log_call', (r) => (firedQc(r) ? 'call-qc' : 'call'));
}

export async function logSoa(formData: FormData): Promise<void> {
  await submitRecord(formData, parseSoaForm, 'agent_log_soa', () => 'soa');
}

export async function logEnrollment(formData: FormData): Promise<void> {
  await submitRecord(formData, parseEnrollmentForm, 'agent_log_enrollment', () => 'enrollment');
}
