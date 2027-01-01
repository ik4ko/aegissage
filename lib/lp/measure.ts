/**
 * Lead pipeline PR-08: one measurement tick (every 5 minutes from pg_cron
 * through /api/internal/measure).
 *
 *   1. GA4 drain     claim due rows → send → record (delivered / retry / invalid)
 *   1b. Google Ads   PR-12: only when the agent turned automatic upload on
 *                    (lp.offline_mode() = 'api') and the account is set up:
 *                    sign in first, then claim → one request per conversion
 *                    action → record (with Google's requestId)
 *   1c. Meta        PR-13: only while lp.meta_capi_on() (dataset check on
 *                    file, agent turned it on) and the dataset is set up:
 *                    claim → one request → record (with Meta's fbtrace_id)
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
import {
  buildIngestRequest,
  readIngestResponse,
  type DmOutcome,
  type GoogleAdsConfig,
  type OfflineClaim,
} from './google-ads-dm';
import { buildEventsRequest, readEventsResponse, type MetaClaim, type MetaConfig, type MetaOutcome } from './meta-capi';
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
  /** PR-12. Absent or null = account not set up: Google rows are not claimed (CSV stays the way). */
  googleAds?: {
    cfg: GoogleAdsConfig;
    offlineMode: () => Promise<string>;
    getToken: () => Promise<{ token: string } | { error: string }>;
    claim: (limit: number) => Promise<OfflineClaim[]>;
    record: (id: string, outcome: DmOutcome) => Promise<string>;
    post: (url: string, body: string, token: string) => Promise<{ status: number; text: () => Promise<string> }>;
  } | null;
  /** PR-13. Absent or null = dataset not set up: Meta rows are not claimed. */
  meta?: {
    cfg: MetaConfig;
    testEventCode: string | null;
    isOn: () => Promise<boolean>;
    claim: (limit: number) => Promise<MetaClaim[]>;
    record: (id: string, outcome: MetaOutcome) => Promise<string>;
    post: (url: string, body: string) => Promise<{ status: number; text: () => Promise<string> }>;
  } | null;
};

export type MeasureSummary = {
  ga4: { configured: boolean; sent: number; retry: number; invalid: number };
  google_ads: { configured: boolean; mode: string | null; sent: number; retry: number; invalid: number; error?: string };
  meta: { configured: boolean; on: boolean; sent: number; retry: number; invalid: number };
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
    google_ads: { configured: Boolean(deps.googleAds), mode: null, sent: 0, retry: 0, invalid: 0 },
    meta: { configured: Boolean(deps.meta), on: false, sent: 0, retry: 0, invalid: 0 },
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

  // 1b. Google Ads (PR-12). Nothing is claimed unless the mode is 'api' and
  // sign-in works, so a setup problem leaves rows waiting, not dying.
  await step('google_ads', async () => {
    const g = deps.googleAds;
    if (!g) return;
    s.google_ads.mode = await g.offlineMode();
    if (s.google_ads.mode !== 'api') return;
    const tok = await g.getToken();
    if ('error' in tok) {
      s.google_ads.error = tok.error;
      deps.log(`[measure] google_ads: ${tok.error}`);
      return;
    }
    const record = async (id: string, out: DmOutcome) => {
      await g.record(id, out);
      if (out.outcome === 'delivered') s.google_ads.sent++;
      else if (out.outcome === 'retry') s.google_ads.retry++;
      else s.google_ads.invalid++;
    };
    const send = async (rows: OfflineClaim[], conversion: string): Promise<void> => {
      const req = buildIngestRequest(rows, conversion, g.cfg);
      if (!req) return;
      for (const r of req.refused) await record(r.id, { outcome: 'invalid', error: `refused: ${r.reason}` });
      if (req.included.length === 0) return;
      let out: DmOutcome;
      try {
        out = await readIngestResponse(await g.post(req.url, req.body, tok.token));
      } catch {
        out = { outcome: 'retry', error: 'network error' };
      }
      // Google refuses the whole request for one bad row: find it by sending one by one.
      if (out.outcome === 'invalid' && req.included.length > 1) {
        const byId = new Map(rows.map((r) => [r.id, r]));
        for (const id of req.included) await send([byId.get(id)!], conversion);
        return;
      }
      for (const id of req.included) await record(id, out);
    };
    for (let b = 0; b < 2; b++) {
      const rows = await g.claim(100);
      const groups = new Map<string, OfflineClaim[]>();
      for (const r of rows) {
        const k = String(r.payload?.conversion ?? '');
        groups.set(k, [...(groups.get(k) ?? []), r]);
      }
      for (const [conversion, list] of groups) await send(list, conversion);
      if (rows.length < 100) break;
    }
  });

  // 1c. Meta (PR-13). Nothing is claimed unless the database says sending
  // is on (dataset check on file) and the dataset is set up.
  await step('meta', async () => {
    const mt = deps.meta;
    if (!mt) return;
    s.meta.on = await mt.isOn();
    if (!s.meta.on) return;
    const record = async (id: string, out: MetaOutcome) => {
      await mt.record(id, out);
      if (out.outcome === 'delivered') s.meta.sent++;
      else if (out.outcome === 'retry') s.meta.retry++;
      else s.meta.invalid++;
    };
    const send = async (rows: MetaClaim[]): Promise<void> => {
      const req = buildEventsRequest(rows, mt.cfg, { testEventCode: mt.testEventCode });
      for (const r of req.refused) await record(r.id, { outcome: 'invalid', error: `refused: ${r.reason}` });
      if (req.included.length === 0) return;
      let out: MetaOutcome;
      try {
        out = await readEventsResponse(await mt.post(req.url, req.body), req.included.length);
      } catch {
        out = { outcome: 'retry', error: 'network error' };
      }
      // Meta refuses the whole request for one bad event: find it by sending one by one.
      if (out.outcome === 'invalid' && req.included.length > 1) {
        const byId = new Map(rows.map((r) => [r.id, r]));
        for (const id of req.included) await send([byId.get(id)!]);
        return;
      }
      for (const id of req.included) await record(id, out);
    };
    for (let b = 0; b < 2; b++) {
      const rows = await mt.claim(100);
      if (rows.length) await send(rows);
      if (rows.length < 100) break;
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
