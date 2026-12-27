import { NextResponse, type NextRequest } from 'next/server';
import { timingSafeEqual } from 'node:crypto';
import { runMeasurement } from '@/lib/lp/measure-run';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * Measurement tick (lead pipeline PR-08, spec §4 and §9).
 *
 * pg_cron calls it every 5 minutes (lp.measure_tick_http) with
 * MEASURE_TICK_SECRET: sends due GA4 rows, mails dead-letter and rule
 * alerts, runs the rules (every 15 min) and sends the 07:30 ET daily report.
 *
 * `?report=now` sends a report right away under its own key (a check on a
 * preview; the 07:30 report still goes out as usual).
 *
 * Own secret, not CRON_SECRET or ROUTER_TICK_SECRET. Unset = disabled
 * (fails closed). Returns counts only.
 */
function authorized(req: NextRequest): boolean {
  const secret = process.env.MEASURE_TICK_SECRET;
  if (!secret || secret.length < 32) return false;
  const header = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? '';
  const a = Buffer.from(header, 'utf8');
  const b = Buffer.from(secret, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

async function run(req: NextRequest) {
  if (!authorized(req)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  try {
    const forceReport = req.nextUrl.searchParams.get('report') === 'now';
    const summary = await runMeasurement({ forceReport });
    return NextResponse.json({ ok: true, ...summary });
  } catch (err) {
    console.error('[measure] tick failed:', err instanceof Error ? err.message : 'unknown error');
    return NextResponse.json({ ok: false, error: 'measure_failed' }, { status: 500 });
  }
}

export const POST = run;
export const GET = run;
