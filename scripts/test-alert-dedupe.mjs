/**
 * One alert email per person (lib/notify/alert-dedupe.ts) and the GA4
 * conversion events (lib/analytics.ts).
 *
 *  1. alreadyAlerted: a sent email inside the window blocks a second alert;
 *     outside the window, failed/skipped rows, or SMS rows do not.
 *  2. Every lead-form path fires exactly one generate_lead per call and the
 *     booking path exactly one booking_request; internal browsers still send
 *     them, tagged traffic_type=internal and debug_mode.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'server-only' || specifier === '@vercel/analytics') {
      return { url: 'data:text/javascript,export function track(){}', shortCircuit: true };
    }
    if (specifier.startsWith('@/')) {
      return nextResolve(new URL(`../${specifier.slice(2)}.ts`, import.meta.url).href, context);
    }
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (specifier.startsWith('.') && !/\.[a-z]+$/.test(specifier)) return nextResolve(`${specifier}.ts`, context);
      throw error;
    }
  },
});

const { alreadyAlerted, BOOKING_AFTER_ALERT_WINDOW_MS, RESUBMIT_WINDOW_MS } = await import('../lib/notify/alert-dedupe.ts');
const now = new Date('2026-11-28T18:30:00Z');
const ago = (ms) => new Date(now.getTime() - ms).toISOString();

assert.ok(alreadyAlerted([{ channel: 'email', status: 'sent', sent_at: ago(60 * 60 * 1000) }], now, BOOKING_AFTER_ALERT_WINDOW_MS));
assert.equal(alreadyAlerted([{ channel: 'email', status: 'sent', sent_at: ago(25 * 60 * 60 * 1000) }], now, BOOKING_AFTER_ALERT_WINDOW_MS), null);
assert.equal(alreadyAlerted([{ channel: 'email', status: 'failed', sent_at: null }], now, BOOKING_AFTER_ALERT_WINDOW_MS), null);
assert.equal(alreadyAlerted([{ channel: 'email', status: 'skipped', sent_at: ago(60000) }], now, RESUBMIT_WINDOW_MS), null);
assert.equal(alreadyAlerted([{ channel: 'sms', status: 'sent', sent_at: ago(60000) }], now, RESUBMIT_WINDOW_MS), null);
assert.ok(alreadyAlerted([{ channel: 'email', status: 'sent', sent_at: ago(5 * 60000) }], now, RESUBMIT_WINDOW_MS));
assert.equal(alreadyAlerted([{ channel: 'email', status: 'sent', sent_at: ago(11 * 60000) }], now, RESUBMIT_WINDOW_MS), null);
console.log('  ok    a booking after an alert within 24h, or a resend within 10 min, sends no second email');

const calls = [];
const store = new Map();
globalThis.window = {
  gtag: (...args) => calls.push(args),
  localStorage: { getItem: (k) => store.get(k) ?? null },
  location: { pathname: '/' },
};
const analytics = await import('../lib/analytics.ts');
const topics = ['I am turning 65 soon', 'I am losing employer coverage', 'I want to review my current coverage', 'I am helping a parent or relative', 'Something else', 'deadlines', 'review'];
const answerSources = fs.readdirSync(new URL('../content/answers/', import.meta.url)).map((f) => `answer-${f.replace('.mdx', '')}`);
const sources = ['contact', 'about', 'state-nj', 'homepage-deadline-capture', 'article-review-form', ...answerSources];
let expected = 0;
for (const source of sources) for (const intent of topics) {
  expected += 1;
  analytics.trackFormSubmit(source, { intent, contactPref: 'phone' });
}
analytics.trackFormSubmit('booking-interstitial', { intent: 'booking', contactPref: 'email' });
const names = calls.map((c) => c[1]);
assert.equal(names.filter((n) => n === 'generate_lead').length, expected);
assert.equal(names.filter((n) => n === 'booking_request').length, 1);
assert.ok(calls.every((c) => c[0] === 'event' && c[2].transport_type === 'beacon'));
console.log(`  ok    ${expected} lead submissions -> ${expected} generate_lead; 1 booking -> 1 booking_request`);

calls.length = 0;
store.set('aegis_internal', '1');
analytics.trackFormSubmit('contact', { intent: 'Something else' });
assert.equal(calls.length, 1);
assert.equal(calls[0][2].traffic_type, 'internal');
assert.equal(calls[0][2].debug_mode, true);
console.log('  ok    internal browsers send the conversion tagged internal + debug');
console.log('alert dedupe and GA4 checks passed');
