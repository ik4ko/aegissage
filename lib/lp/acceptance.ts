/**
 * Lead pipeline PR-09: the pure parts of the pre-launch acceptance run
 * (spec §9). scripts/e2e-synthetic.ts does the I/O; the database re-checks
 * every step it can see itself (lp.acceptance_finish), so this file only
 * builds requests and reads what the script sees from outside:
 *   step 1  the test form submission
 *   step 3  consent boxes unchecked on load (browser)
 *   step 4  the TPMO disclaimer in the page HTML
 *   step 6  the ntfy push on the topic
 *
 * Pure and alias-free (relative, extensionless imports, no 'server-only'),
 * so plain Node loads it in scripts/test-lp-acceptance.mjs.
 */
import { renderTpmoDisclaimerText, buildTpmoCountsConfig } from './tpmo-config';
import { tpmoAreasFor } from '../tpmo';
import { CURRENT_LP_CONSENT } from './consent-text';
import { currentConsentSha256, isFictionalPhone, type IntakeInput } from './intake';

export const ACCEPTANCE_STEPS: ReadonlyArray<{ n: number; title: string }> = [
  { n: 1, title: 'Test form submitted → 200, stored (not spooled)' },
  { n: 2, title: 'One consent row: approved text hash, IP, user agent, page URL' },
  { n: 3, title: 'Consent boxes unchecked on load (browser)' },
  { n: 4, title: 'Page HTML carries the TPMO disclaimer with the right counts' },
  { n: 5, title: 'Lead graded; lead_submitted + lead_qualified recorded' },
  { n: 6, title: 'Push on the phone + [A] URGENT email within 10 s' },
  { n: 7, title: 'Call tap recorded with the consent check allowed' },
  { n: 8, title: 'Quiet hours: a call at 22:00 ET is refused' },
  { n: 9, title: 'Suppression: after "stop", contact is refused' },
  { n: 10, title: 'GA4 test copy valid; Google offline row built, not uploaded' },
  { n: 11, title: 'Report counts leave the test lead out; report email sent' },
  { n: 12, title: 'Consent rows cannot be edited (append-only)' },
];

/** Lead-form pages checked in steps 3 and 4. Every one renders consent boxes today. */
export const ACCEPTANCE_FORM_PAGES = ['/', '/contact', '/about', '/book'] as const;

/** Edgewater, NJ: in the paid geo (NJ/NY), real civil geography. */
export const ACCEPTANCE_ZIP = '07020';
/** The router answers a test lead only at Aegis Sage's own domain. */
export const ACCEPTANCE_EMAIL = 'contact@aegissage.com';
/** Fill time the form claims; above MIN_FILL_MS so the lead is not flagged too_fast. */
export const ACCEPTANCE_FILL_MS = 9000;
/** Step 6: push and email within this many seconds of the lead. */
export const ALERT_SLA_SECONDS = 10;

export type StepResult = { ok: boolean; detail: string };

/** A gclid shape lp.outbox_gclid() accepts; marked as a test in the value itself. */
export function acceptanceGclid(runId: string): string {
  return `TeSt-acceptance-${runId.replace(/-/g, '').slice(0, 16)}`;
}

/**
 * The form body exactly as the lead form sends it to /api/intake. The run id
 * is the intake key, which is how the database ties the lead to the run.
 * Consent: all three boxes ticked (so every gate is exercised), wording =
 * the current approved version and its hash.
 */
export function buildAcceptanceIntake(o: { runId: string; phone: string; baseUrl: string; now: number }): IntakeInput {
  if (!isFictionalPhone(o.phone)) throw new Error('acceptance phone must be a fictional NXX-555-01xx number');
  const base = o.baseUrl.replace(/\/+$/, '');
  return {
    intakeKey: o.runId,
    fullName: 'Acceptance Test',
    phone: o.phone,
    email: ACCEPTANCE_EMAIL,
    zip: ACCEPTANCE_ZIP,
    partAB: 'yes',
    turning65: false,
    needCategory: 'plan_ending',
    language: 'en',
    consent: {
      call: true,
      text: true,
      email: true,
      textVersionId: CURRENT_LP_CONSENT.id,
      renderedSha256: currentConsentSha256(),
      checkboxDefaultUnchecked: true,
    },
    formStartedAt: o.now - ACCEPTANCE_FILL_MS,
    pageUrl: `${base}/contact`,
    formKind: 'web_form',
    attribution: {
      utm_source: 'acceptance',
      utm_medium: 'cpc',
      utm_campaign: 'acceptance-test',
      utm_content: 'ACCEPTANCE',
      gclid: acceptanceGclid(o.runId),
      landing_url: `${base}/contact`,
      touched_at: new Date(o.now - ACCEPTANCE_FILL_MS).toISOString(),
    },
    isTest: true,
  };
}

/** Step 1: 200 with {ok:true}. {queued:true} means the database was not reached (spool). */
export function readIntakeAnswer(status: number, body: unknown): StepResult {
  const b = (body ?? {}) as { ok?: boolean; queued?: boolean; error?: string };
  if (status === 200 && b.ok === true && b.queued === true) {
    return { ok: false, detail: 'POST /api/intake 200 but spooled: the preview could not write to Supabase (check its env and the PR-03/PR-04 setup)' };
  }
  if (status === 200 && b.ok === true) return { ok: true, detail: 'POST /api/intake 200' };
  return { ok: false, detail: `POST /api/intake ${status}${b.error ? `: ${b.error.slice(0, 120)}` : ''}` };
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** Visible text of server HTML, as a crawler sees it (same rules as scripts/test-tpmo-html.mjs). */
export function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/\s+/g, ' ');
}

/** Step 4, one page: the server HTML contains the disclaimer lib/site.ts says this route must state. */
export function checkPageDisclaimer(route: string, status: number, html: string): StepResult {
  if (status !== 200) return { ok: false, detail: `${route}: HTTP ${status}` };
  const expected = renderTpmoDisclaimerText(tpmoAreasFor(route));
  if (htmlToText(html).includes(expected)) {
    const m = expected.match(/represent (\d+) organizations which offer (\d+) products in ([^.]+)\./);
    return { ok: true, detail: `${route}: ${m ? `${m[1]}/${m[2]} in ${m[3]}` : 'count-free wording'}` };
  }
  return { ok: false, detail: `${route}: disclaimer missing or counts differ (expected "${expected.slice(0, 160)}…")` };
}

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])]));
  }
  return v;
}

/** Step 4, database half: lp.app_config.tpmo_counts equals what lib/site.ts builds. */
export function checkTpmoMirror(dbCounts: unknown): StepResult {
  const same = JSON.stringify(canonical(dbCounts)) === JSON.stringify(canonical(buildTpmoCountsConfig()));
  return same
    ? { ok: true, detail: 'database TPMO mirror = lib/site.ts' }
    : { ok: false, detail: 'database TPMO mirror differs from lib/site.ts (the daily sync has not run since the last recount; run /api/internal/sync-leads)' };
}

export type CheckboxState = { page: string; label: string; checked: boolean };

/** Step 3: at least one consent box per page, and none checked on load. */
export function checkConsentBoxes(pages: readonly string[], boxes: CheckboxState[]): StepResult {
  const empty = pages.filter((p) => !boxes.some((b) => b.page === p));
  const checked = boxes.filter((b) => b.checked);
  if (empty.length > 0) return { ok: false, detail: `no consent box found on ${empty.join(', ')}` };
  if (checked.length > 0) {
    return { ok: false, detail: `checked on load: ${checked.map((b) => `${b.page} "${b.label.slice(0, 40)}"`).join('; ')}` };
  }
  return { ok: true, detail: `${pages.length} pages, ${boxes.length} consent boxes, none checked on load` };
}

export type NtfyMessage = { event?: string; time?: number; click?: string; title?: string };

/** Lines of ntfy's /json?poll=1 answer → the first push for this lead (matched by its tap link). */
export function findNtfyPush(ndjson: string, leadId: string): NtfyMessage | null {
  const tail = `/admin/lead/${leadId}`;
  for (const line of ndjson.split('\n')) {
    if (!line.trim()) continue;
    let m: NtfyMessage;
    try {
      m = JSON.parse(line) as NtfyMessage;
    } catch {
      continue;
    }
    if (m.event === 'message' && typeof m.click === 'string' && m.click.endsWith(tail)) return m;
  }
  return null;
}

export function ntfyPollUrl(server: string, topic: string, sinceUnix: number): string {
  return `${server.replace(/\/+$/, '')}/${encodeURIComponent(topic)}/json?poll=1&since=${Math.max(0, Math.floor(sinceUnix))}`;
}

/** Step 6, phone half: ntfy stamps whole seconds, so the lead time is floored too. */
export function checkNtfyPush(m: NtfyMessage | null, leadCreatedAt: string): StepResult {
  if (!m || typeof m.time !== 'number') return { ok: false, detail: 'no push for this lead on the ntfy topic' };
  const lag = m.time - Math.floor(new Date(leadCreatedAt).getTime() / 1000);
  return lag <= ALERT_SLA_SECONDS
    ? { ok: true, detail: `ntfy push ${Math.max(0, lag)} s after the lead` }
    : { ok: false, detail: `ntfy push ${lag} s after the lead (limit ${ALERT_SLA_SECONDS} s)` };
}

/** Plain-text summary for the console and the run artifact. No phone, email or name. */
export function formatSummary(r: { passed: boolean; run_id: string; steps: Record<string, StepResult> }): string {
  const lines = [`Acceptance run ${r.run_id}: ${r.passed ? 'PASSED (all 12 steps green)' : 'FAILED'}`];
  for (const s of ACCEPTANCE_STEPS) {
    const got = r.steps[String(s.n)];
    lines.push(`  ${got?.ok ? 'ok  ' : 'FAIL'}  ${String(s.n).padStart(2)}  ${s.title}${got?.detail ? `\n              ${got.detail}` : ''}`);
  }
  return lines.join('\n');
}
