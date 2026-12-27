/**
 * Lead pipeline PR-08: the daily 2-minute report and the two alert emails
 * (spec §9). Pure rendering of what lp.daily_report() / lp.evaluate_rules()
 * return: aggregates only, no names, phones, emails or ZIPs. Test leads are
 * already left out by the database (acceptance step 11).
 *
 * Every number that is not recorded yet says so ("not recorded"); nothing is
 * filled in, estimated or carried over.
 */

export type Funnel = {
  leads_submitted: number;
  leads_qualified: number;
  connected_calls_60: number;
  qualified_calls: number;
  soas: number;
  applications: number;
  leads: number;
  out_of_geo: number;
  fraud_flagged: number;
  speed: { n: number; attempted: number; p50_min: number | null; p90_min: number | null };
  missed_calls: { inbound: number; missed: number };
  creatives: { utm_content: string; submitted: number; qualified: number }[];
  spend_usd: number | null;
  impressions: number | null;
  from: string;
  to: string;
};

export type RuleResult = {
  rule_id: string;
  description: string;
  fired: boolean;
  recommendation: string;
  value: number | null;
  sample: number | null;
  min_sample: number;
  action?: string;
  newly_fired?: boolean;
  threshold?: number;
  comparator?: string;
};

export type DailyReport = {
  day: string;
  yesterday: Funnel;
  to_date: Funnel;
  experiment: { id: string; status: string; budget_cap: number; start_date: string | null; acceptance_test_passed: boolean } | null;
  rules: RuleResult[];
  test_events_excluded: number;
  outbox: Record<string, number>;
};

export type Email = { subject: string; text: string };

/** Worst first: ops problems before traffic problems before upside. */
const ACTION_ORDER = ['recommend_fix_ops', 'recommend_pause', 'recommend_kill_creative', 'alert', 'recommend_scale'] as const;
const ACTION_SHORT: Record<string, string> = {
  recommend_fix_ops: 'Fix call handling',
  recommend_pause: 'Consider pausing ads',
  recommend_kill_creative: 'Consider stopping one ad',
  alert: 'Check something',
  recommend_scale: 'Could scale (your call)',
};
const ACTION_LONG: Record<string, string> = {
  recommend_fix_ops: 'Fix call handling before buying more clicks. Pausing ads is your call; nothing was changed.',
  recommend_pause: 'Consider pausing the paid campaign. Budget changes are yours (G3); nothing was changed.',
  recommend_kill_creative: 'Consider stopping that ad (G1 toggle). No budget change.',
  alert: 'Have a look. Nothing was changed.',
  recommend_scale: 'Numbers look good. Any budget increase is your decision (G3); nothing was changed.',
};

export function topAction(rules: RuleResult[]): { key: string | null; rule: RuleResult | null } {
  for (const key of ACTION_ORDER) {
    const rule = rules.find((r) => r.fired && r.recommendation === key);
    if (rule) return { key, rule };
  }
  return { key: null, rule: null };
}

const pct = (num: number, den: number) => (den > 0 ? ` (${Math.round((num / den) * 100)}%)` : '');

/** Decimal staffed minutes → m:ss. */
export function mmss(min: number | null | undefined): string {
  if (min === null || min === undefined || !Number.isFinite(min)) return '-';
  const total = Math.round(min * 60);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

const etDate = (iso: string, withYear = false) =>
  new Date(iso).toLocaleDateString('en-US', {
    timeZone: 'America/New_York', month: 'short', day: 'numeric', ...(withYear ? { year: 'numeric' } : {}),
  });

const dayLabel = (day: string) =>
  new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', {
    timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric', year: 'numeric',
  });

function row(label: string, a: string, b: string): string {
  return `${label.padEnd(34)}${a.padEnd(18)}${b}`;
}

function speedCell(f: Funnel): string {
  if (!f.speed || f.speed.n === 0) return 'no leads';
  return `${mmss(f.speed.p50_min)} / ${mmss(f.speed.p90_min)}`;
}

function ruleLine(r: RuleResult): string {
  switch (r.recommendation) {
    case 'no_data':
      return `${r.rule_id}  no data yet`;
    case 'below_min_sample':
      return `${r.rule_id}  waiting for ${r.min_sample} (have ${r.sample ?? 0})`;
    case 'ok':
      return `${r.rule_id}  ok`;
    default:
      return `${r.rule_id}  FIRED: ${r.description}`;
  }
}

export function renderDailyReport(rep: DailyReport): Email {
  const y = rep.yesterday;
  const t = rep.to_date;
  const { key, rule } = topAction(rep.rules);
  const subject = `Aegis daily · ${rep.day} · ${y.qualified_calls} QC · ${key ? ACTION_SHORT[key] : 'No action'}`;

  const testLine = rep.experiment
    ? rep.experiment.status === 'running'
      ? `$100 test: running since ${rep.experiment.start_date ?? '-'}`
      : `$100 test: ${rep.experiment.acceptance_test_passed ? 'acceptance passed, not started' : 'not started (waits for the acceptance run, PR-09)'}`
    : '$100 test: not set up';

  const tSpeedOk = t.speed && t.speed.n > 0 && t.speed.p90_min !== null ? (t.speed.p90_min <= 5 ? '  p90 SLA 5:00 met' : '  p90 SLA 5:00 MISSED') : '';
  const top = t.creatives.find((c) => c.qualified > 0);
  const bottom = [...t.creatives].filter((c) => c.qualified === 0).sort((a, b) => b.submitted - a.submitted)[0];
  const outbox = Object.entries(rep.outbox)
    .filter(([k]) => !k.endsWith(':skipped_policy'))
    .map(([k, n]) => `${k.replace(':', ' ')} ${n}`)
    .join(', ');

  const lines = [
    `Aegis Sage daily report for ${dayLabel(rep.day)} (New York time). Counts only; test leads left out.`,
    '',
    row('', 'YESTERDAY', `TO DATE (${etDate(t.from)} to ${etDate(t.to, true)})`),
    row('Spend', y.spend_usd === null ? 'not recorded' : `$${y.spend_usd.toFixed(2)}`, t.spend_usd === null ? 'not recorded' : `$${t.spend_usd.toFixed(2)}`),
    row('Leads (submitted / qualified)', `${y.leads_submitted} / ${y.leads_qualified}${pct(y.leads_qualified, y.leads_submitted)}`, `${t.leads_submitted} / ${t.leads_qualified}${pct(t.leads_qualified, t.leads_submitted)}`),
    row('Qualified calls (QC)', String(y.qualified_calls), String(t.qualified_calls)),
    row('Cost per QC', 'not recorded', `not recorded${t.qualified_calls < 5 ? '  [under 5 QC: not decision-grade]' : ''}`),
    row('Time to first call p50 / p90', speedCell(y), `${speedCell(t)}${tSpeedOk}`),
    row('Missed public-line calls', `${y.missed_calls.missed} of ${y.missed_calls.inbound}`, `${t.missed_calls.missed} of ${t.missed_calls.inbound}${pct(t.missed_calls.missed, t.missed_calls.inbound)}`),
    row('Connected calls (60 s or more)', String(y.connected_calls_60), String(t.connected_calls_60)),
    row('Scope of Appointment / applications', `${y.soas} / ${y.applications}`, `${t.soas} / ${t.applications}`),
    row('Out of area / likely fraud', `${y.out_of_geo} / ${y.fraud_flagged}`, `${t.out_of_geo} / ${t.fraud_flagged}`),
    row('Tap-to-call taps', 'in GA4 (phone_click)', 'intent only, not calls'),
    '',
    `Ad with most qualified leads (to date)  ${top ? `${top.utm_content}: ${top.qualified} qualified of ${top.submitted}` : '-'}`,
    `Ad with leads but none qualified        ${bottom ? `${bottom.utm_content}: ${bottom.submitted} lead${bottom.submitted === 1 ? '' : 's'}, 0 qualified` : '-'}`,
    '',
    'Rules (provisional until the Prompt 1 numbers are set):',
    ...rep.rules.map((r) => `  ${ruleLine(r)}`),
    '',
    `ACTION  ${rule ? `${rule.rule_id}: ${rule.description}. ${ACTION_LONG[key!]}` : 'No action.'}`,
    '',
    testLine,
    `Test events left out yesterday: ${rep.test_events_excluded}`,
    `Measurement outbox: ${outbox || 'empty'}`,
    'Google Ads upload rows and failed sends: /admin/conversions',
  ];
  return { subject, text: lines.join('\n') };
}

export function renderRuleAlert(r: RuleResult, day: string): Email {
  const key = r.recommendation;
  return {
    subject: `Aegis rule ${r.rule_id} fired · ${ACTION_SHORT[key] ?? key}`,
    text: [
      `${r.rule_id} (provisional): ${r.description}.`,
      '',
      `Value: ${r.value ?? '-'} (${r.comparator ?? ''} ${r.threshold ?? ''}), based on ${r.sample ?? 0} (minimum ${r.min_sample}).`,
      `Day: ${day} (New York time).`,
      '',
      ACTION_LONG[key] ?? 'Nothing was changed.',
      'You get this once per rule per day. The daily report at 07:30 shows it again.',
    ].join('\n'),
  };
}

export function renderDeadAlert(a: { destination: string; dead_today: number; last_error: string | null }): Email {
  const where = a.destination === 'ga4' ? 'Google Analytics' : a.destination;
  return {
    subject: `Aegis measurement: ${a.dead_today} ${where} send${a.dead_today === 1 ? '' : 's'} failed today`,
    text: [
      `${a.dead_today} measurement event${a.dead_today === 1 ? '' : 's'} could not be sent to ${where} today and will not be retried on their own.`,
      `Last error: ${a.last_error ?? '-'}`,
      '',
      'Leads, calls and consent are not affected: they are stored in Supabase. Only the copy sent to analytics is missing.',
      'After fixing the cause (for example GA4_API_SECRET), press "Send them again" on /admin/conversions.',
    ].join('\n'),
  };
}
