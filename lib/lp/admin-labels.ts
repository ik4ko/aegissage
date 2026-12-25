/** Plain-language labels for the agent pages (lead pipeline PR-06). Pure module. */

export const GATE_REASON: Record<string, string> = {
  ok: 'Allowed.',
  ok_test: 'Allowed (test lead).',
  internal: 'Internal alert.',
  quiet_hours: 'Quiet hours. Calls and texts only between 8 am and 9 pm Eastern.',
  suppressed: 'This person asked not to be contacted this way.',
  revoked: 'This person took back permission.',
  no_consent: 'No permission for this. They did not tick that box.',
  max_attempts: 'Three call attempts already made. No more calls unless they reach out again.',
  out_of_geo: 'Outside New Jersey, New York and Pennsylvania.',
  redacted: 'Details deleted at their request.',
  no_phone: 'No phone number on file.',
  no_lead: 'Lead not found.',
};

export const gateText = (reason: string | null | undefined) =>
  (reason && GATE_REASON[reason]) || `Not allowed (${reason ?? 'unknown'}).`;

export const NEED_LABEL: Record<string, string> = {
  new_to_medicare: 'New to Medicare',
  review_current_plan: 'Review current coverage',
  plan_ending: 'Plan ending',
  help_with_costs: 'Help with costs',
  other: 'Other',
};

export const PURPOSE_LABEL: Record<string, string> = {
  agent_alert: 'Alert to you',
  auto_ack: 'Auto-reply email',
  first_attempt: 'Call (1st)',
  retry: 'Call (again)',
  booking_link: 'Booking link',
};

export const fmtEt = (iso: string) =>
  new Date(iso).toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'short' }) + ' ET';

export function formatUsPhone(e164: string | null | undefined): string {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164 ?? '');
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : (e164 ?? '—');
}
