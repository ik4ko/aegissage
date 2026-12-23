/**
 * Replays the intake spool (runbook R-4) into lp.intake_lead().
 *
 * When Supabase was unreachable, /api/intake encrypted each submission to the
 * age public key and wrote it to Vercel Blob under intake-spool/. This script
 * runs on Erekle's machine (the private key never goes to Vercel):
 *
 *   LP_SPOOL_AGE_IDENTITY_FILE=~/aegis-spool.key \
 *   BLOB_READ_WRITE_TOKEN=... NEXT_PUBLIC_SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... \
 *   node --experimental-strip-types --no-warnings scripts/lp-spool-replay.mjs [--dry-run]
 *
 * Idempotent: lp.intake_lead() returns the existing lead for an intake_key it
 * has seen, so a second run creates nothing. A blob is deleted only after the
 * database has confirmed the lead (new or already there). Prints counts only,
 * never names, phones or emails.
 */
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (specifier.startsWith('.') && !/\.[a-z]+$/.test(specifier)) {
        return nextResolve(`${specifier}.ts`, context);
      }
      throw error;
    }
  },
});

const { list, get, del } = await import('@vercel/blob');
const { Decrypter } = await import('age-encryption');
const { createClient } = await import('@supabase/supabase-js');
const { SPOOL_PREFIX, toReplayPayload } = await import('../lib/lp/intake.ts');

const dryRun = process.argv.includes('--dry-run');
const need = (name) => {
  const v = process.env[name];
  if (!v) {
    console.error(`missing env ${name}`);
    process.exit(2);
  }
  return v;
};

const identity = process.env.LP_SPOOL_AGE_IDENTITY_FILE
  ? readFileSync(process.env.LP_SPOOL_AGE_IDENTITY_FILE.replace(/^~/, process.env.HOME ?? ''), 'utf8')
      .split('\n')
      .find((l) => l.startsWith('AGE-SECRET-KEY-'))
  : need('LP_SPOOL_AGE_IDENTITY');
if (!identity) {
  console.error('no AGE-SECRET-KEY line found in the identity file');
  process.exit(2);
}
need('BLOB_READ_WRITE_TOKEN');
const supabase = dryRun
  ? null
  : createClient(need('NEXT_PUBLIC_SUPABASE_URL'), need('SUPABASE_SERVICE_ROLE_KEY'), {
      auth: { persistSession: false, autoRefreshToken: false },
    });

const decrypter = new Decrypter();
decrypter.addIdentity(identity.trim());

const counts = { found: 0, created: 0, already_there: 0, failed: 0, deleted: 0 };
let cursor;
do {
  const page = await list({ prefix: SPOOL_PREFIX, cursor, limit: 100 });
  cursor = page.hasMore ? page.cursor : undefined;
  for (const blob of page.blobs) {
    counts.found += 1;
    try {
      const res = await get(blob.pathname, { access: 'private', useCache: false });
      if (!res || res.statusCode !== 200) throw new Error('blob not readable');
      const bytes = new Uint8Array(await new Response(res.stream).arrayBuffer());
      const envelope = JSON.parse(await decrypter.decrypt(bytes, 'text'));
      const rpc = toReplayPayload(envelope);
      if (dryRun) {
        console.log(`would replay ${blob.pathname} (captured ${rpc.captured_at})`);
        continue;
      }
      const { data, error } = await supabase.schema('lp').rpc('intake_lead', { p: rpc });
      if (error) throw new Error(`${error.code ?? ''} ${error.message}`);
      if (data.replayed) counts.already_there += 1;
      else counts.created += 1;
      await del(blob.url);
      counts.deleted += 1;
    } catch (err) {
      counts.failed += 1;
      console.error(`FAILED ${blob.pathname}: ${err instanceof Error ? err.message : err}`);
    }
  }
} while (cursor);

console.log(JSON.stringify({ dry_run: dryRun, ...counts }));
process.exit(counts.failed > 0 ? 1 : 0);
