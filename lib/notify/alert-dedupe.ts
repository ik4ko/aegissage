import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { normalizeEmail, normalizePhone } from '@/lib/match';

/**
 * One alert email per person.
 *
 * Two situations used to email Erekle twice about the same person:
 *
 *  1. The lead form, then /book. The form sent its alert; the booking
 *     details matched that same contact and sent a second alert.
 *  2. The same form sent twice (a double tap, a resend after a slow reply).
 *
 * Rule, applied in app/api/contact/route.ts:
 *
 *  - A booking for a person who already got an alert email in the last
 *    BOOKING_AFTER_ALERT_WINDOW_MS sends no new email. The booking is still
 *    written to their contact row (booking_status, context.booking), and a
 *    `skipped` delivery row records why no email went out.
 *  - Any submission from a person who got an alert email in the last
 *    RESUBMIT_WINDOW_MS sends no new email. The row is still stored.
 *
 * Every submission is still saved; only the duplicate email is dropped.
 * Google Calendar's own "Appointment booked" email to the calendar owner is
 * sent by Google, not by this site, and is not affected by anything here.
 */
export const BOOKING_AFTER_ALERT_WINDOW_MS = 24 * 60 * 60 * 1000;
export const RESUBMIT_WINDOW_MS = 10 * 60 * 1000;

export type DeliveryRow = {
  channel: string;
  status: string;
  sent_at: string | null;
};

/** Pure decision, unit-tested in scripts/test-alert-dedupe.mjs. */
export function alreadyAlerted(rows: DeliveryRow[], now: Date, windowMs: number): DeliveryRow | null {
  const since = now.getTime() - windowMs;
  return (
    rows.find(
      (row) =>
        row.channel === 'email' &&
        row.status === 'sent' &&
        row.sent_at !== null &&
        new Date(row.sent_at).getTime() >= since,
    ) ?? null
  );
}

/**
 * Contact ids for the same person (email, else phone) created since `sinceIso`.
 * Phone is stored as typed, so recent rows are normalised in JS, as the
 * booking match in the route already does.
 */
export async function contactIdsForPerson(
  supabase: SupabaseClient,
  email: string | null | undefined,
  phone: string | null | undefined,
  sinceIso: string,
): Promise<string[]> {
  const ids = new Set<string>();
  const emailKey = normalizeEmail(email);
  const phoneKey = normalizePhone(phone);

  if (emailKey) {
    const { data } = await supabase
      .from('contacts')
      .select('id')
      .ilike('email', emailKey)
      .gte('created_at', sinceIso)
      .limit(20);
    for (const row of data ?? []) ids.add(row.id as string);
  }
  if (phoneKey) {
    const { data } = await supabase
      .from('contacts')
      .select('id, phone')
      .not('phone', 'is', null)
      .gte('created_at', sinceIso)
      .limit(200);
    for (const row of data ?? []) {
      if (normalizePhone(row.phone as string) === phoneKey) ids.add(row.id as string);
    }
  }
  return [...ids];
}

/** The most recent sent alert email for any of these contacts within the window, if any. */
export async function recentAlertFor(
  supabase: SupabaseClient,
  contactIds: string[],
  now: Date,
  windowMs: number,
): Promise<DeliveryRow | null> {
  if (contactIds.length === 0) return null;
  const { data, error } = await supabase
    .from('notification_deliveries')
    .select('channel, status, sent_at')
    .in('contact_id', contactIds)
    .eq('channel', 'email')
    .eq('status', 'sent')
    .gte('sent_at', new Date(now.getTime() - windowMs).toISOString())
    .order('sent_at', { ascending: false })
    .limit(1);
  // If the check itself fails, send the alert: a duplicate beats a lost lead.
  if (error) return null;
  return alreadyAlerted((data ?? []) as DeliveryRow[], now, windowMs);
}
