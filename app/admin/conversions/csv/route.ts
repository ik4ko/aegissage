import { NextResponse } from 'next/server';
import { checkAdmin } from '@/lib/lp/admin-auth';
import type { AgentMeasurement } from '@/lib/lp/measure-admin';
import { buildOfflineCsv } from '@/lib/lp/offline-csv';

export const dynamic = 'force-dynamic';

/**
 * Google Ads offline conversions CSV (agent + TOTP only). Downloading
 * changes nothing; the rows stay "waiting" until the agent confirms the
 * upload on /admin/conversions. `?n=` = how many rows the page showed, so
 * the file and the confirm button cover the same rows.
 */
export async function GET(req: Request) {
  const gate = await checkAdmin();
  if (gate.state !== 'ok') return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const { data, error } = await gate.supabase.schema('lp').rpc('agent_measurement');
  if (error) return NextResponse.json({ error: 'Could not load the rows' }, { status: 500 });
  const m = data as AgentMeasurement;
  const n = Number(new URL(req.url).searchParams.get('n') ?? '500');
  const rows = m.offline_pending.slice(0, Number.isInteger(n) && n > 0 ? Math.min(n, 500) : 500);
  const { csv } = buildOfflineCsv(rows);
  const day = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  return new NextResponse(csv, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="aegis-google-ads-conversions-${day}.csv"`,
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex',
    },
  });
}
