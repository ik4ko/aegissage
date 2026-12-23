import 'server-only';

import { put } from '@vercel/blob';
import { Encrypter } from 'age-encryption';
import { spoolPathFor, type IntakeRpcPayload, type SpoolEnvelope } from './intake';

/**
 * Database-down fallback for /api/intake (spec §1, runbook R-4).
 *
 * The submission is encrypted to an age PUBLIC key and written to a private
 * Vercel Blob object. The matching private key never lives in Vercel: the
 * replay runs from Erekle's machine (scripts/lp-spool-replay.mjs), and
 * lp.intake_lead() is idempotent on intake_key, so replaying twice is safe.
 *
 * Env:
 *   LP_SPOOL_AGE_RECIPIENT  age public key (age1...)
 *   BLOB_READ_WRITE_TOKEN   Vercel Blob store token (set by Vercel when a store is linked)
 */

export type SpoolResult = { ok: true; pathname: string } | { ok: false; detail: string };

export function isSpoolConfigured(): boolean {
  return Boolean(process.env.LP_SPOOL_AGE_RECIPIENT && process.env.BLOB_READ_WRITE_TOKEN);
}

export async function spoolIntake(rpc: IntakeRpcPayload, reason: string): Promise<SpoolResult> {
  const recipient = process.env.LP_SPOOL_AGE_RECIPIENT;
  if (!recipient || !process.env.BLOB_READ_WRITE_TOKEN) {
    return { ok: false, detail: 'spool not configured (LP_SPOOL_AGE_RECIPIENT / BLOB_READ_WRITE_TOKEN)' };
  }
  try {
    const envelope: SpoolEnvelope = { v: 1, spooled_at: new Date().toISOString(), reason: reason.slice(0, 200), rpc };
    const e = new Encrypter();
    e.addRecipient(recipient);
    const ciphertext = await e.encrypt(JSON.stringify(envelope));
    const pathname = spoolPathFor(rpc);
    await put(pathname, Buffer.from(ciphertext), {
      access: 'private',
      contentType: 'application/octet-stream',
      addRandomSuffix: false,
      allowOverwrite: true, // same intake_key = same submission
    });
    return { ok: true, pathname };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : 'unknown spool error' };
  }
}
