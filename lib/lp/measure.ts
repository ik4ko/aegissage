/**
 * Lead pipeline PR-08: one measurement tick (every 5 minutes from pg_cron
 * through /api/internal/measure).
 *
 *   1. GA4 drain     claim due rows → send → record (delivered / retry / invalid)
 *   2. dead letters  one alert email per destination per day
 *   3. rules         lp.evaluate_rules() (runs itself only every 15 min);
 *                    an alert email for each rule that newly fired, once a day
 *   4. daily report  lp.report_claim(): due at 07:30 ET for yesterday, once
 *
 * The database decides what is due and claims it; this module only sends
 * and reports back. Each step is independent: one failing never stops the
 * others. Pure (injected I/O) so scripts/test-lp-measure.mjs runs it offline.
 * Nothing here writes a budget or a campaign (G3).
 */
import { buildGa4Request, readGa4Response, type Ga4Outcome, type Ga4Payload } from './ga4-mp';
import { renderDailyReport, renderDeadAlert, renderRuleAlert, type DailyReport, type Email, type RuleResult } from './daily-report';

export type OutboxClaim = { id: string; attempt: number; payload: Ga4Payload };
export type DeadAlert = { key: string; destination: string; dead_today: number; last_error: string | null };
export type RulesRun = { ran: boolean; day?: string; rules?: RuleResult[] };
export type SendEmailResult = { status: 'sent'; messageId?: string } | { status: 'failed' | 'skipped'; detail: string };

export type MeasureDeps = {
  ga4: { measurementId: string; apiSecret: string } | null;
  /** False = no email provider: nothing is claimed, so the report and alerts go out once it is set. */
  emailReady: boolean;
  claimGa4: (limit: number) => Promise<OutboxClaim[]>;
  recordGa4: (id: string, outcome: Ga4Outcome) => Promise<string>;
  post: (url: string, body: string) => Promise<{ status: number; text: () => Promise<string> }>;
  deadAlerts: () => Promise<DeadAlert[]>;
  evaluateRules: () => Promise<RulesRun>;
  claimJob: (key: string) => Promise<boolean>;
  recordJob: (key: string, outcome: 'sent' | 'failed' | 'skipped', messageId?: string) => Promise<void>;
  claimReport: (force: boolean) => Promise<{ key: string; report: DailyReport } | null>;
  sendEmail: (msg: Email) => Promise<SendEmailResult>;
  log: (line: string) => void;
};

export type MeasureSummary = {
  ga4: { configured: boolean; sent: number; retry: number; invalid: number };
  dead_alerts: number;
  rules: { ran: boolean; fired: number; alerts: number };
  report: 'sent' | 'failed' | 'skipped' | 'not_due';
  errors: string[];
};

const BATCH = 25;
const MAX_BATCHES = 4;

async function recordEmail(deps: MeasureDeps, key: string, msg: Email): Promise<'sent' | 'failed' | 'skipped'> {
  const res = await deps.sendEmail(msg);
  const outcome = res.status;
  await deps.recordJob(key, outcome, res.status === 'sent' ? res.messageId : undefined);
  return outcome;
}

export async function runMeasure(deps: MeasureDeps, opts: { forceReport?: boolean } = {}): Promise<MeasureSummary> {
  const s: MeasureSummary = {
    ga4: { configured: Boolean(deps.ga4), sent: 0, retry: 0, invalid: 0 },
    dead_alerts: 0,
    rules: { ran: false, fired: 0, alerts: 0 },
    report: 'not_due',
    errors: [],
  };
  const step = async (name: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err) {
      s.errors.push(name);
      deps.log(`[measure] ${name} failed: ${err instanceof Error ? err.message : 'unknown error'}`);
    }
  };

  // 1. GA4. Without a secret nothing is claimed: rows wait (up to 72 h).
  await step('ga4', async () => {
    if (!deps.ga4) return;
    for (let b = 0; b < MAX_BATCHES; b++) {
      const rows = await deps.claimGa4(BATCH);
      for (const row of rows) {
        const req = buildGa4Request(row.payload, deps.ga4);
        let out: Ga4Outcome;
        if ('refused' in req) {
          out = { outcome: 'invalid', error: `refused: ${req.refused}` };
        } else {
          try {
            out = await readGa4Response(await deps.post(req.url, req.body), req.test);
          } catch {
            out = { outcome: 'retry', error: 'network error' };
          }
        }
        await deps.recordGa4(row.id, out);
        if (out.outcome === 'delivered') s.ga4.sent++;
        else if (out.outcome === 'retry') s.ga4.retry++;
        else s.ga4.invalid++;
      }
      if (rows.length < BATCH) break;
    }
  });

  // 2. Dead letters (claimed per destination per day by the database).
  await step('dead_alerts', async () => {
    if (!deps.emailReady) return;
    for (const a of await deps.deadAlerts()) {
      if ((await recordEmail(deps, a.key, renderDeadAlert(a))) === 'sent') s.dead_alerts++;
    }
  });

  // 3. Rules: an alert only when a rule newly fires, once per rule per day.
  await step('rules', async () => {
    const run = await deps.evaluateRules();
    s.rules.ran = run.ran;
    if (!run.ran || !run.rules || !run.day) return;
    s.rules.fired = run.rules.filter((r) => r.fired).length;
    if (!deps.emailReady) return;
    for (const r of run.rules.filter((x) => x.newly_fired)) {
      const key = `rule-alert:${r.rule_id}:${run.day}`;
      if (!(await deps.claimJob(key))) continue;
      if ((await recordEmail(deps, key, renderRuleAlert(r, run.day))) === 'sent') s.rules.alerts++;
    }
  });

  // 4. Daily report.
  await step('report', async () => {
    if (!deps.emailReady) return;
    const claim = await deps.claimReport(Boolean(opts.forceReport));
    if (!claim) return;
    s.report = await recordEmail(deps, claim.key, renderDailyReport(claim.report));
  });

  return s;
}
