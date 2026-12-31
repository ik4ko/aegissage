/**
 * Lead pipeline PR-08: Google Ads offline conversions as a CSV (spec §5,
 * "Daily CSV upload by hand"). PR-12 adds the automatic upload (Data Manager
 * API, lib/lp/google-ads-dm.ts) after the policy check (A-7); this file stays
 * the way until the agent turns that on, and the way back if it is off.
 *
 * GCLID-only: click id, conversion name, time, value, currency. No hashed
 * email or phone (no enhanced conversions). Test rows never get here: the
 * database marks them skipped_policy when they are built (acceptance step 10).
 *
 * Format: Google Ads → Goals → Conversions → Uploads, "Conversions from
 * clicks" template, with the time zone given on the first line.
 */

/**
 * Conversion action names. Each must exist in Google Ads as an "Import →
 * Conversions from clicks" action with exactly this name before the first
 * upload, or Google rejects those rows.
 */
export const OFFLINE_CONVERSION_NAMES: Record<string, string> = {
  lead_submitted: 'Lead',
  lead_qualified: 'Qualified lead',
  qualified_call: 'Qualified call',
  application_submitted: 'Application submitted',
};

export type OfflineRow = {
  id: string;
  conversion: string;
  gclid: string;
  occurred_at: string;
  value: number | string | null;
  currency: string;
};

const GCLID = /^[A-Za-z0-9_-]{10,200}$/;
export const OFFLINE_TZ = 'America/New_York';

/** "2026-12-26 14:03:00" in New York time (matches the TimeZone line). */
export function nyTime(iso: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: OFFLINE_TZ,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(iso));
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

/** Rows that cannot be uploaded are left out and counted, never "fixed". */
export function buildOfflineCsv(rows: OfflineRow[]): { csv: string; included: string[]; skipped: number } {
  const lines = [`Parameters:TimeZone=${OFFLINE_TZ}`, 'Google Click ID,Conversion Name,Conversion Time,Conversion Value,Conversion Currency'];
  const included: string[] = [];
  let skipped = 0;
  for (const r of rows) {
    const name = OFFLINE_CONVERSION_NAMES[r.conversion];
    const value = Number(r.value ?? 0);
    if (!name || !GCLID.test(r.gclid) || !Number.isFinite(Date.parse(r.occurred_at)) || !Number.isFinite(value) || r.currency !== 'USD') {
      skipped++;
      continue;
    }
    lines.push([r.gclid, name, nyTime(r.occurred_at), String(value), 'USD'].join(','));
    included.push(r.id);
  }
  return { csv: `${lines.join('\r\n')}\r\n`, included, skipped };
}
