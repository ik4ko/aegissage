/**
 * One-time: makes the key pair for the intake spool (runbook R-4).
 *
 *   node scripts/lp-spool-keygen.mjs > ~/aegis-spool.key
 *
 * The file holds the PRIVATE key; keep it on your Mac and in your password
 * manager, never in Vercel or Git. The public key (age1..., printed to the
 * terminal) goes in Vercel as LP_SPOOL_AGE_RECIPIENT.
 */
import { generateX25519Identity, identityToRecipient } from 'age-encryption';

const identity = await generateX25519Identity();
const recipient = await identityToRecipient(identity);
process.stdout.write(`# public key: ${recipient}\n${identity}\n`);
process.stderr.write(`\nLP_SPOOL_AGE_RECIPIENT=${recipient}\n(put this in Vercel; keep the private key file safe)\n`);
