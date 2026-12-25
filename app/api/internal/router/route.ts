import { NextResponse, type NextRequest } from 'next/server';
import { timingSafeEqual } from 'node:crypto';
import { routeLeads } from '@/lib/lp/router-run';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Router backstop (lead pipeline PR-06, spec §6).
 *
 * /api/intake already runs the router for each new lead the moment it is
 * stored. This endpoint is the every-minute sweep that covers what has to
 * happen LATER: the repeat push for an A lead at +3 minutes, the 08:55 push
 * for a lead that arrived after hours, and a retry when a run died halfway.
 * pg_cron calls it (lp.router_tick_http) with ROUTER_TICK_SECRET.
 *
 * Its own secret, not CRON_SECRET: the Vault copy in Supabase can only run
 * this sweep. Unset = endpoint disabled (fails closed). Returns counts only.
 */
function authorized(req: NextRequest): boolean {
  const secret = process.env.ROUTER_TICK_SECRET;
  if (!secret || secret.length < 32) return false;
  const header = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? '';
  const a = Buffer.from(header, 'utf8');
  const b = Buffer.from(secret, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

async function run(req: NextRequest) {
  if (!authorized(req)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  try {
    const summary = await routeLeads();
    return NextResponse.json({ ok: true, ...summary });
  } catch (err) {
    console.error('[router] tick failed:', err);
    return NextResponse.json({ ok: false, error: 'router_failed' }, { status: 500 });
  }
}

export const POST = run;
export const GET = run;
