/** Phone push for new leads (lib/notify/push.ts): masked, reminder for A only, never throws. */
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (specifier.startsWith('@/')) return nextResolve(new URL(`../${specifier.slice(2)}.ts`, import.meta.url).href, context);
      if (specifier.startsWith('.') && !/\.[a-z]+$/.test(specifier)) return nextResolve(`${specifier}.ts`, context);
      throw error;
    }
  },
});

const { pushMessages, sendLeadPush, validTopic } = await import('../lib/notify/push.ts');
const TOPIC = 'test-topic-0123456789abcdef';
const lead = { score: 'A', zip: '07020', preferredContact: 'phone', source: 'booking-interstitial' };

const a = pushMessages(lead);
assert.equal(a.length, 2);
assert.equal(a[0].priority, 5);
assert.equal(a[0].delay, undefined);
assert.equal(a[1].delay, '10m');
assert.match(a[0].body, /Grade A, wants a call, ZIP 070xx, booking page/);
console.log('  ok    A lead: one urgent push now, one reminder after 10 minutes');

for (const score of ['B', 'C', undefined]) assert.equal(pushMessages({ ...lead, score }).length, 1);
console.log('  ok    other leads: one normal push');

// Extra fields and hostile values must never reach the relay.
const leaky = { ...lead, zip: '07020; Jane', preferredContact: 'Jane 5551234567', source: 'jane@example.com', name: 'Jane Doe', phone: '5551234567' };
const sent = [];
const ok = async (url, init) => { sent.push({ url, ...init }); return { ok: true, status: 200 }; };
assert.deepEqual(await sendLeadPush(leaky, TOPIC, ok), { status: 'sent' });
assert.deepEqual(await sendLeadPush(lead, TOPIC, ok), { status: 'sent' });
const wire = JSON.stringify(sent);
for (const secret of ['Jane', 'jane@', '5551234567', '07020']) assert.ok(!wire.includes(secret), secret);
assert.ok(sent.every((r) => r.url === `https://ntfy.sh/${TOPIC}`));
for (const r of sent) for (const v of Object.values(r.headers)) assert.match(v, /^[\x20-\x7e]*$/);
console.log('  ok    no name, phone, email or full ZIP is ever sent; headers are plain ASCII');

let called = false;
const spy = async () => { called = true; return { ok: true }; };
assert.equal((await sendLeadPush(lead, '', spy)).status, 'skipped');
assert.equal((await sendLeadPush(lead, 'short', spy)).status, 'skipped');
assert.equal(called, false);
assert.equal(validTopic('has spaces in it and is long'), false);
console.log('  ok    no topic or a weak topic: nothing is sent');

assert.equal((await sendLeadPush(lead, TOPIC, async () => ({ ok: false, status: 429 }))).status, 'failed');
assert.equal((await sendLeadPush(lead, TOPIC, async () => { throw new Error('down'); })).status, 'failed');
console.log('  ok    a push outage is reported, never thrown');
console.log('lead push checks passed');
