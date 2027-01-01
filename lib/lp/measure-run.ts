import 'server-only';

import { Resend } from 'resend';
import { advisor, site } from '@/lib/site';
import { getServerSupabase } from '@/lib/supabase/server';
import { GA4_DEFAULT_MEASUREMENT_ID, validApiSecret, validMeasurementId } from './ga4-mp';
import { runMeasure, type DeadAlert, type MeasureSummary, type OutboxClaim, type RulesRun, type SendEmailResult } from './measure';
import type { DailyReport, Email } from './daily-report';
import type { DmOutcome, OfflineClaim } from './google-ads-dm';
import { googleAccessToken, googleAdsReadiness, postIngest } from './google-ads-run';
import type { MetaClaim, MetaOutcome } from './meta-capi';
import { metaReadiness, metaTestEventCode, postMetaEvents } from './meta-capi-run';

/**
 * Wires lib/lp/measure.ts to Supabase (service role, lp functions only),
 * GA4 and Resend. Called by /api/internal/measure (pg_cron, every 5 min).
 *
 * Env:
 *   GA4_API_SECRET        Measurement Protocol secret (GA4 → Admin → Data
 *                         streams → web → Measurement Protocol API secrets).
 *                         Unset = GA4 rows wait in the outbox (up to 72 h).
 *   GA4_MEASUREMENT_ID    optional; default is the site's own G- id.
 *   GOOGLE_ADS_* / GOOGLE_DM_*  PR-12 automatic Google Ads upload (see
 *                         lib/lp/google-ads-run.ts). Used only while the
 *                         agent has it switched on (lp.offline_mode() = 'api').
 *   META_*               PR-13 Meta Conversions API (see lib/lp/meta-capi-run.ts).
 *                         Used only while lp.meta_capi_on() (dataset check on file).
 *   RESEND_API_KEY, NOTIFY_EMAIL_FROM: report + alerts, sent to advisor.email
 *   (contact@aegissage.com). They carry counts only.
 */

export function ga4Config(): { measurementId: string; apiSecret: string } | null {
  const id = process.env.GA4_MEASUREMENT_ID?.trim() || GA4_DEFAULT_MEASUREMENT_ID;
  const secret = process.env.GA4_API_SECRET?.trim();
  return validMeasurementId(id) && validApiSecret(secret) ? { measurementId: id, apiSecret: secret } : null;
}

async function sendEmail(msg: Email): Promise<SendEmailResult> {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) return { status: 'skipped', detail: 'RESEND_API_KEY not set' };
  try {
    const { data, error } = await new Resend(apiKey).emails.send({
      from: process.env.NOTIFY_EMAIL_FROM ?? `${site.name} <notifications@${site.domain}>`,
      to: [advisor.email],
      subject: msg.subject,
      text: msg.text,
    });
    if (error) return { status: 'failed', detail: error.message };
    return { status: 'sent', messageId: data?.id };
  } catch (err) {
    return { status: 'failed', detail: err instanceof Error ? err.message : 'unknown error' };
  }
}

export async function runMeasurement(opts: { forceReport?: boolean } = {}): Promise<MeasureSummary | { configured: false }> {
  const supabase = getServerSupabase();
  if (!supabase) return { configured: false };
  const lp = () => supabase.schema('lp');
  const must = <T>(name: string, r: { data: T; error: { message: string } | null }): T => {
    if (r.error) throw new Error(`${name}: ${r.error.message}`);
    return r.data;
  };

  const gads = googleAdsReadiness();
  const meta = metaReadiness();

  return runMeasure(
    {
      ga4: ga4Config(),
      googleAds: gads.ready
        ? {
            cfg: gads.cfg,
            offlineMode: async () => String(must('offline_mode', await lp().rpc('offline_mode')) ?? 'csv'),
            getToken: () => googleAccessToken(),
            claim: async (limit) =>
              (must('outbox_claim', await lp().rpc('outbox_claim', { p_destination: 'google_offline', p_limit: limit })) ??
                []) as OfflineClaim[],
            record: async (id: string, out: DmOutcome) =>
              String(
                must(
                  'outbox_result',
                  await lp().rpc('outbox_result', {
                    p_id: id,
                    p_outcome: out.outcome,
                    p_error: 'error' in out ? out.error : null,
                    p_ref: out.ref ?? null,
                  }),
                ),
              ),
            post: postIngest,
          }
        : null,
      meta: meta.ready
        ? {
            cfg: meta.cfg,
            testEventCode: metaTestEventCode(),
            isOn: async () => Boolean(must('meta_capi_on', await lp().rpc('meta_capi_on'))),
            claim: async (limit) =>
              (must('outbox_claim', await lp().rpc('outbox_claim', { p_destination: 'meta_capi', p_limit: limit })) ??
                []) as MetaClaim[],
            record: async (id: string, out: MetaOutcome) =>
              String(
                must(
                  'outbox_result',
                  await lp().rpc('outbox_result', {
                    p_id: id,
                    p_outcome: out.outcome,
                    p_error: 'error' in out ? out.error : null,
                    p_ref: out.ref ?? null,
                  }),
                ),
              ),
            post: postMetaEvents,
          }
        : null,
      emailReady: Boolean(process.env.RESEND_API_KEY),
      claimGa4: async (limit) =>
        (must('outbox_claim', await lp().rpc('outbox_claim', { p_destination: 'ga4', p_limit: limit })) ?? []) as OutboxClaim[],
      recordGa4: async (id, out) =>
        String(
          must(
            'outbox_result',
            await lp().rpc('outbox_result', { p_id: id, p_outcome: out.outcome, p_error: 'error' in out ? out.error : null }),
          ),
        ),
      post: async (url, body) => {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
          signal: AbortSignal.timeout(8000),
        });
        return { status: res.status, text: () => res.text() };
      },
      deadAlerts: async () => (must('outbox_dead_alerts', await lp().rpc('outbox_dead_alerts', {})) ?? []) as DeadAlert[],
      evaluateRules: async () => must('evaluate_rules', await lp().rpc('evaluate_rules', {})) as RulesRun,
      claimJob: async (key) => Boolean(must('job_claim', await lp().rpc('job_claim', { p_key: key }))),
      recordJob: async (key, outcome, messageId) => {
        must('job_record', await lp().rpc('job_record', { p_key: key, p_outcome: outcome, p_message_id: messageId ?? null }));
      },
      claimReport: async (force) =>
        must('report_claim', await lp().rpc('report_claim', { p_force: force })) as { key: string; report: DailyReport } | null,
      sendEmail,
      log: (line) => console.warn(line),
    },
    opts,
  );
}
