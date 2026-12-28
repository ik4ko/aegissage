/**
 * Pre-launch acceptance run (lead machine spec §9, PR-09) = the SPEND GATE.
 *
 * Runs the 12 steps against a deployed preview with one TEST lead on a
 * fictional NXX-555-01xx number, then asks the database to close the run.
 * The database re-checks every step it can see itself; only when all 12
 * pass does it set lp.experiments.acceptance_test_passed_at (no campaign can
 * be ENABLED before that). Starting the $100 test stays Erekle's decision.
 *
 *   npm run acceptance -- --base https://<preview>.vercel.app
 *
 * Env (never printed):
 *   SUPABASE_URL (or NEXT_PUBLIC_SUPABASE_URL), SUPABASE_SERVICE_ROLE_KEY
 *       the project the preview writes to
 *   NTFY_TOPIC (+ NTFY_URL, NTFY_TOKEN if set on Vercel)   step 6 topic poll
 *   MEASURE_TICK_SECRET                                     steps 10-11
 *   VERCEL_AUTOMATION_BYPASS_SECRET  only if the preview is protected
 *
 * Flags: --base <url>  --commit <sha>  --call-wait <seconds, default 600>
 *        --out <file.json> (summary; no phone, email or name)
 *        --pages-only  steps 3 + 4 (page half) only, no database, no lead;
 *                      also accepts http://localhost:<port> (CI, built site)
 *
 * Step 7 needs one tap from Erekle: the script prints the lead link; open it
 * on the phone (signed in at /admin), tap Call, hang up. Run it between
 * 08:00 and 20:30 New York time, or the Call tap is (rightly) refused.
 */
import { writeFileSync } from 'node:fs';
import { createClient } from '@supabase/supabase-js';
import { chromium } from 'playwright';
import { CURRENT_LP_CONSENT } from '../lib/lp/consent-text';
import { currentConsentSha256 } from '../lib/lp/intake';
import {
  ACCEPTANCE_FORM_PAGES,
  buildAcceptanceIntake,
  checkConsentBoxes,
  checkNtfyPush,
  checkPageDisclaimer,
  checkTpmoMirror,
  findNtfyPush,
  formatSummary,
  ntfyPollUrl,
  readIntakeAnswer,
  type CheckboxState,
  type StepResult,
} from '../lib/lp/acceptance';

type Json = Record<string, unknown>;

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
function die(msg: string, code = 2): never {
  console.error(`e2e-synthetic: ${msg}`);
  process.exit(code);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const pagesOnly = process.argv.includes('--pages-only');
const base = (arg('base', process.env.ACCEPTANCE_BASE_URL) ?? '').replace(/\/+$/, '');
const localOk = pagesOnly && /^http:\/\/localhost(:\d+)?$/.test(base);
if (!localOk && !/^https:\/\/[A-Za-z0-9.-]+$/.test(base)) {
  die('--base must be the preview origin, e.g. https://aegissage-git-x.vercel.app');
}
const bypass = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
const extraHeaders: Record<string, string> = bypass
  ? { 'x-vercel-protection-bypass': bypass, 'x-vercel-set-bypass-cookie': 'true' }
  : {};

/** Step 4, page half: server HTML of every lead-form page. */
async function checkPagesHtml(): Promise<StepResult[]> {
  const results: StepResult[] = [];
  for (const route of ACCEPTANCE_FORM_PAGES) {
    try {
      const res = await fetch(`${base}${route}`, { headers: extraHeaders, redirect: 'follow' });
      results.push(checkPageDisclaimer(route, res.status, await res.text()));
    } catch (err) {
      results.push({ ok: false, detail: `${route}: ${err instanceof Error ? err.message : 'fetch failed'}` });
    }
  }
  return results;
}

/** Step 3: a real browser, after hydration. */
async function checkPagesBrowser(): Promise<StepResult> {
  const boxes: CheckboxState[] = [];
  try {
    const browser = await chromium.launch();
    const ctx = await browser.newContext({ extraHTTPHeaders: extraHeaders });
    const page = await ctx.newPage();
    for (const route of ACCEPTANCE_FORM_PAGES) {
      await page.goto(`${base}${route}`, { waitUntil: 'networkidle', timeout: 45_000 });
      await page.waitForTimeout(1500); // after hydration: a script that ticks a box would have run by now
      const found = await page.evaluate(() => {
        const visible = (el: Element) => {
          const r = (el as HTMLElement).getBoundingClientRect();
          return r.width > 0 && r.height > 0 && el.getAttribute('aria-hidden') !== 'true';
        };
        const labelOf = (el: Element) => {
          const id = el.getAttribute('id');
          const byFor = id ? document.querySelector(`label[for="${CSS.escape(id)}"]`) : null;
          return (el.getAttribute('aria-label') || byFor?.textContent || el.closest('label')?.textContent || '').trim();
        };
        const radix = [...document.querySelectorAll('[role="checkbox"]')].filter(visible).map((el) => ({
          label: labelOf(el),
          checked: el.getAttribute('aria-checked') === 'true' || el.getAttribute('data-state') === 'checked',
        }));
        const native = [...document.querySelectorAll('input[type="checkbox"]')].filter(visible).map((el) => ({
          label: labelOf(el),
          checked: (el as HTMLInputElement).checked,
        }));
        return [...radix, ...native];
      });
      for (const b of found) boxes.push({ page: route, ...b });
    }
    await browser.close();
  } catch (err) {
    return { ok: false, detail: `browser: ${err instanceof Error ? err.message.split('\n')[0] : 'failed'}` };
  }
  return checkConsentBoxes(ACCEPTANCE_FORM_PAGES, boxes);
}

if (pagesOnly) {
  // Steps 3 and 4 (page half) only: no database, no test lead. CI runs this
  // against the built site; it is not an acceptance run.
  const html = await checkPagesHtml();
  const browser = await checkPagesBrowser();
  for (const r of html) console.log(`  ${r.ok ? 'ok  ' : 'FAIL'}  step 4  ${r.detail}`);
  console.log(`  ${browser.ok ? 'ok  ' : 'FAIL'}  step 3  ${browser.detail}`);
  process.exit(html.every((r) => r.ok) && browser.ok ? 0 : 1);
}
const commit = (arg('commit', process.env.GITHUB_SHA ?? '') ?? '').toLowerCase();
const callWaitS = Number(arg('call-wait', '600'));
const out = arg('out');

const supaUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
const supaKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!supaUrl || !supaKey) die('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required (the project the preview writes to)');
const ntfyTopic = process.env.NTFY_TOPIC;
const ntfyServer = process.env.NTFY_URL || 'https://ntfy.sh';
const measureSecret = process.env.MEASURE_TICK_SECRET;
// Step 7 needs the call window (quiet hours 08:00-21:00 ET); leave 30 minutes.
const etNow = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  .format(new Date());
const [h, m] = etNow.split(':').map(Number);
if (h * 60 + m < 8 * 60 || h * 60 + m > 20 * 60 + 30) {
  die(`it is ${etNow} in New York. Run between 08:00 and 20:30 ET: the Call tap (step 7) is refused in quiet hours.`);
}

const db = createClient(supaUrl, supaKey, { auth: { persistSession: false, autoRefreshToken: false } }).schema('lp');
async function rpc<T = Json>(fn: string, args: Json): Promise<T> {
  const { data, error } = await db.rpc(fn, args);
  if (error) throw new Error(`lp.${fn}: ${error.message}`);
  return data as T;
}

const client: Record<string, StepResult> = {};

// ── open the run ──────────────────────────────────────────────────────────
let begin: { run_id: string; phone: string; call_window_open: boolean };
try {
  begin = await rpc('acceptance_begin', {
    p_base_url: base,
    p_commit: /^[0-9a-f]{7,40}$/.test(commit) ? commit : '',
    p_consent_version: CURRENT_LP_CONSENT.id,
    p_consent_sha256: currentConsentSha256(),
  });
} catch (err) {
  die(`cannot start: ${err instanceof Error ? err.message : String(err)}`);
}
const run = begin.run_id;
console.log(`Acceptance run ${run} against ${base}`);

// ── steps 3 + 4: the lead-form pages (read-only, before the test lead exists) ──
const pageResults = await checkPagesHtml();
client['3'] = await checkPagesBrowser();
console.log(`  step 3: ${client['3'].detail}`);

// ── step 1: the test form ─────────────────────────────────────────────────
const t0 = Date.now();
try {
  const body = buildAcceptanceIntake({ runId: run, phone: begin.phone, baseUrl: base, now: t0 });
  const res = await fetch(`${base}/api/intake`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': run, 'user-agent': 'aegis-acceptance/1 (PR-09)', ...extraHeaders },
    body: JSON.stringify(body),
  });
  client['1'] = readIntakeAnswer(res.status, await res.json().catch(() => ({})));
} catch (err) {
  client['1'] = { ok: false, detail: `POST /api/intake: ${err instanceof Error ? err.message : 'failed'}` };
}
console.log(`  step 1: ${client['1'].detail}`);

type Check = {
  lead: null | { id: string; created_at: string; grade: string | null };
  steps?: Record<string, Json & { ok?: boolean; detail?: string; tpmo_counts?: unknown }>;
};
const check = () => rpc<Check>('acceptance_check', { p_run: run });

// Wait for the lead and the router (it runs right after the form's response).
let chk: Check = { lead: null };
for (let i = 0; i < 15; i++) {
  chk = await check();
  if (chk.lead && chk.steps?.['6']?.ok) break;
  await sleep(2000);
}

// Step 4 = every page right AND the database mirror equal to lib/site.ts.
const mirror = chk.steps ? checkTpmoMirror(chk.steps['4']?.tpmo_counts) : { ok: false, detail: 'no database answer' };
client['4'] = {
  ok: pageResults.every((p) => p.ok) && mirror.ok,
  detail: [...pageResults.map((p) => p.detail), mirror.detail].join('; '),
};

if (!chk.lead) {
  console.error('  no lead was stored for this run; closing it as failed');
} else {
  const lead = chk.lead;

  // ── step 6: the push on the topic ─────────────────────────────────────────
  if (!ntfyTopic) {
    client['6'] = { ok: false, detail: 'NTFY_TOPIC not given to the script (use the same topic as Vercel)' };
  } else {
    let msg = null;
    for (let i = 0; i < 10 && !msg; i++) {
      try {
        const res = await fetch(ntfyPollUrl(ntfyServer, ntfyTopic, Math.floor(t0 / 1000) - 60), {
          headers: process.env.NTFY_TOKEN ? { authorization: `Bearer ${process.env.NTFY_TOKEN}` } : {},
        });
        msg = findNtfyPush(await res.text(), lead.id);
      } catch {
        /* retry */
      }
      if (!msg) await sleep(2000);
    }
    client['6'] = checkNtfyPush(msg, lead.created_at);
  }
  console.log(`  step 6: ${client['6'].detail}; ${chk.steps?.['6']?.detail ?? ''}`);

  // ── step 7: one tap from Erekle ───────────────────────────────────────────
  console.log(
    `\n  STEP 7 — on your phone: open ${base}/admin/lead/${lead.id}\n` +
      `  (the TEST push opens the same lead), tap Call, then hang up.\n` +
      `  Waiting up to ${Math.round(callWaitS / 60)} minutes…\n`,
  );
  const until = Date.now() + callWaitS * 1000;
  while (Date.now() < until) {
    chk = await check();
    if (chk.steps?.['7']?.ok) break;
    await sleep(5000);
  }
  console.log(`  step 7: ${chk.steps?.['7']?.detail ?? 'no answer'}`);

  // ── step 8 before step 9 (after a suppression the gate says "suppressed" first) ──
  const q = await rpc<Json>('acceptance_quiet_hours', { p_run: run });
  console.log(`  step 8: ${String(q.detail)}`);
  const s = await rpc<Json>('acceptance_suppress', { p_run: run });
  console.log(`  step 9: ${String(s.detail)}`);

  // ── steps 10 + 11: drain GA4 and send a report now ────────────────────────
  if (!measureSecret) {
    console.error('  MEASURE_TICK_SECRET not given: steps 10 and 11 cannot pass');
  } else {
    for (let i = 0; i < 3; i++) {
      const res = await fetch(`${base}/api/internal/measure${i === 0 ? '?report=now' : ''}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${measureSecret}`, ...extraHeaders },
      });
      const ans = (await res.json().catch(() => ({}))) as Json;
      console.log(`  measure tick: HTTP ${res.status} ${JSON.stringify({ ga4: ans.ga4, report: ans.report })}`);
      chk = await check();
      if (chk.steps?.['10']?.ok && chk.steps?.['11']?.ok) break;
      await sleep(5000);
    }
  }
}

// ── close the run (the database re-checks 2, 5-12 and decides) ────────────
const fin = await rpc<{ passed: boolean; run_id: string; steps: Record<string, StepResult>; experiment: Json }>(
  'acceptance_finish',
  { p_run: run, p_client: client },
);
console.log(`\n${formatSummary(fin)}`);
console.log(
  fin.passed
    ? `\nSpend gate open: EXP-100-TEST acceptance passed at ${String(fin.experiment?.acceptance_test_passed_at)}. Starting the test (G3) is still your call.`
    : '\nSpend gate stays closed. Fix the failed steps and run again (each run uses a new test number).',
);
if (out) writeFileSync(out, JSON.stringify({ run_id: fin.run_id, passed: fin.passed, base_url: base, steps: fin.steps }, null, 2));
process.exit(fin.passed ? 0 : 1);
