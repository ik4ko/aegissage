import { NextResponse, after } from 'next/server';
import { getServerSupabase } from '@/lib/supabase/server';
import { sendContactAlert } from '@/lib/notify/send-contact-alert';
import type { ContactPayload } from '@/lib/validations/contact';
import { advisor } from '@/lib/site';
import {
  appFraudFlags,
  buildRpcPayload,
  checkConsentText,
  intakeSchema,
  type IntakePayload,
  type IntakeResult,
  type IntakeRpcPayload,
} from '@/lib/lp/intake';
import { spoolIntake } from '@/lib/lp/intake-spool';
import { routeLeads } from '@/lib/lp/router-run';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Lead pipeline intake (spec §1, PR-04).
 *
 *   1 validate (strict zod: any extra field is refused, C-06)
 *   2 consent text must be the current version and hash (G2 is enforced again in the DB)
 *   3-7 lp.intake_lead(): dedupe, fraud, geo, grade, consent row, events: ONE transaction
 *   FALLBACK: database unreachable → encrypted Blob spool + agent alert email
 *
 * Not linked from any public form yet. The forms move here once Erekle has
 * approved consent text v1 at /admin/consent (otherwise every grant is refused).
 * After a lead is stored, the PR-06 router sends the agent email and push and,
 * if approved and consented, the auto-reply (lib/lp/router-run.ts). The spool
 * fallback still emails Erekle directly, because the router needs the database.
 */

const GENERIC_ERROR = `Something went wrong saving that. Please call ${advisor.phone}. I do not want you stuck.`;

/** Postgres codes raised by lp.intake_lead() for bad input: the person can fix these. */
const INPUT_ERROR_CODES = new Set(['22023', '22P02', '23514']);

function clientIp(req: Request): string | null {
  const forwarded = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  return forwarded || req.headers.get('x-real-ip')?.trim() || null;
}

/** The internal alert reuses the existing email format (Erekle's own inbox, as /api/contact does). */
function alertPayload(p: IntakePayload): ContactPayload {
  return {
    name: p.fullName,
    email: p.email || undefined,
    phone: p.phone || undefined,
    zip: p.zip,
    topic: undefined,
    preferredContact: p.consent.call ? 'phone' : p.consent.text ? 'text' : 'email',
    source: `lp-intake:${p.needCategory}${p.turning65 ? ':turning-65' : ''}${p.isTest ? ':TEST' : ''}`,
    consent: true,
    partsAB: p.partAB,
    foundVia: p.foundVia || undefined,
    consentSms: p.consent.text,
    consentMarketing: false,
  };
}

async function fallback(p: IntakePayload, rpc: IntakeRpcPayload, reason: string) {
  console.error(`[intake] LP_INTAKE_FALLBACK reason=${reason} key=${rpc.intake_key}`);
  const spool = await spoolIntake(rpc, reason);
  if (!spool.ok) console.error(`[intake] LP_SPOOL_FAILED key=${rpc.intake_key} — ${spool.detail}`);
  // Erekle hears about the person either way; the email is the record of last resort.
  await sendContactAlert(alertPayload(p));
  if (spool.ok) return NextResponse.json({ ok: true, queued: true });
  return NextResponse.json({ error: GENERIC_ERROR }, { status: 503 });
}

export async function POST(req: Request) {
  let json: unknown;
  try {
    json = await req.json();
  } catch {
    return NextResponse.json({ error: 'Could not read that submission.' }, { status: 400 });
  }

  // Honeypot first: a bot learns nothing, and nothing is stored or spooled.
  if (json && typeof json === 'object' && typeof (json as { website?: unknown }).website === 'string'
      && (json as { website: string }).website.trim() !== '') {
    console.warn(`[intake] honeypot from ${clientIp(req) ?? 'unknown'}`);
    return NextResponse.json({ ok: true });
  }

  const parsed = intakeSchema.safeParse(json);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const unknownKey = first?.code === 'unrecognized_keys';
    return NextResponse.json(
      { error: unknownKey ? 'Please refresh the page and try again.' : (first?.message ?? 'Please check the form and try again.') },
      { status: 400 },
    );
  }
  const p = parsed.data;

  const headerKey = req.headers.get('idempotency-key');
  if (headerKey && headerKey !== p.intakeKey) {
    return NextResponse.json({ error: 'Please refresh the page and try again.' }, { status: 400 });
  }

  const consent = checkConsentText(p);
  if (!consent.ok) {
    console.warn(`[intake] consent text ${consent.reason} (${p.consent.textVersionId})`);
    return NextResponse.json(
      { error: 'This page was updated. Please refresh it and send the form again.' },
      { status: 409 },
    );
  }

  const now = new Date();
  const ip = clientIp(req);
  const rpc = buildRpcPayload(p, {
    now,
    ip,
    userAgent: req.headers.get('user-agent'),
    fraudFlags: appFraudFlags({
      formStartedAt: p.formStartedAt,
      now: now.getTime(),
      ipCountry: req.headers.get('x-vercel-ip-country'),
      ipRegion: req.headers.get('x-vercel-ip-country-region'),
      zip: p.zip,
      ip,
    }),
  });

  const supabase = getServerSupabase();
  if (!supabase) return fallback(p, rpc, 'supabase_not_configured');

  let result: IntakeResult;
  try {
    const { data, error } = await supabase.schema('lp').rpc('intake_lead', { p: rpc });
    if (error) {
      if (error.code && INPUT_ERROR_CODES.has(error.code)) {
        console.warn(`[intake] rejected by lp.intake_lead: ${error.code} ${error.message}`);
        return NextResponse.json({ error: 'Please check the form and try again.' }, { status: 400 });
      }
      return fallback(p, rpc, `rpc_error:${error.code ?? 'unknown'}:${error.message}`);
    }
    result = data as IntakeResult;
  } catch (err) {
    return fallback(p, rpc, `rpc_throw:${err instanceof Error ? err.message : 'unknown'}`);
  }

  if (!result.replayed) {
    // PR-06 router: agent email + push + consented auto-reply, right after the
    // response (spec §6 step 1: no cron wait). The pg_cron sweep covers
    // anything this run does not finish.
    after(async () => {
      try {
        const summary = await routeLeads(result.lead_id);
        if ('due' in summary && (summary.failed > 0 || summary.skipped > 0)) {
          console.warn(`[intake] router for ${result.lead_id}: ${JSON.stringify(summary)}`);
        }
      } catch (err) {
        console.error(`[intake] router failed for ${result.lead_id}:`, err);
      }
    });
  }

  return NextResponse.json({ ok: true });
}
