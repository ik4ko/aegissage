/**
 * Lead pipeline PR-06: router loop, ntfy push masking, auto-reply wording.
 * The database half (router_due / router_claim / can_contact / Call tap) is
 * covered by npm run test:lp-db (test_router.sql).
 *
 *   node --experimental-strip-types --no-warnings scripts/test-lp-router.mjs
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'server-only') return { url: 'data:text/javascript,', shortCircuit: true };
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (specifier.startsWith('.') && !/\.[a-z]+$/.test(specifier)) return nextResolve(`${specifier}.ts`, context);
      throw error;
    }
  },
});

const R = await import('../lib/lp/router.ts');
const A = await import('../lib/lp/auto-ack.ts');
const { advisor, tpmoCountsByArea } = await import('../lib/site.ts');

let passed = 0;
const test = async (name, fn) => {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
};

const lead = (over = {}) => ({
  id: '3f1c2a4e-1111-4222-8333-444455556666',
  created_at: '2026-12-22T14:00:00.000Z',
  grade: 'A',
  zip: '07020',
  state: 'NJ',
  need_category: 'plan_ending',
  part_ab: 'yes',
  turning_65: false,
  full_name: 'Mary Q Person',
  phone: '+12015552345',
  email: 'mary@example.com',
  channels: ['call', 'email'],
  language: 'en',
  source_channel: 'facebook',
  self_reported_source: null,
  is_test: false,
  fraud_score: 0,
  duplicate_of: null,
  geo_in_scope: true,
  staffed_now: true,
  callback_at: '2026-12-22T14:00:42.000Z',
  ...over,
});

// ── push payload: masked ───────────────────────────────────────────────
await test('push carries grade · ZIP3 · need · age and nothing that identifies the person', () => {
  const now = new Date('2026-12-22T14:00:42.000Z');
  const m = R.pushMessage(lead(), 'push_1', now);
  assert.equal(m.body, 'A · 070xx · plan_ending · 0:42');
  const all = JSON.stringify(m);
  for (const secret of ['Mary', 'Person', '2015552345', '555-2345', 'mary@example.com', '07020', 'yes']) {
    assert.ok(!all.includes(secret), `push must not contain ${secret}`);
  }
  assert.equal(m.click, 'https://www.aegissage.com/admin/lead/3f1c2a4e-1111-4222-8333-444455556666');
  assert.equal(m.priority, 5);
  assert.match(m.title, /^[\x20-\x7e]+$/, 'title travels in a header: ASCII only');
});

await test('push priority by grade; repeat push titled; test leads marked', () => {
  const now = new Date('2026-12-22T14:03:05.000Z');
  assert.equal(R.pushMessage(lead({ grade: 'B' }), 'push_1', now).priority, 4);
  assert.equal(R.pushMessage(lead({ grade: 'C' }), 'push_1', now).priority, 3);
  assert.equal(R.pushMessage(lead(), 'push_2', now).title, 'Still waiting A');
  const t = R.pushMessage(lead({ is_test: true }), 'push_1', now);
  assert.ok(t.title.startsWith('TEST ') && t.body.startsWith('TEST · '));
  assert.equal(R.ageLabel('2026-12-22T12:00:00Z', new Date('2026-12-22T13:02:03Z')), '1:02:03');
});

// ── ntfy sender against a local server ───────────────────────────────────
await test('ntfy: POST to the topic with title/priority/click headers; bearer token when set', async () => {
  const got = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      got.push({ url: req.url, headers: req.headers, body });
      res.writeHead(req.url.endsWith('fail-topic-xxxxxxxxxxxxxxx') ? 500 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'abc123' }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const msg = R.pushMessage(lead(), 'push_1', new Date('2026-12-22T14:00:42Z'));
  try {
    const ok = await R.sendNtfy(msg, { url, topic: 'aegis_lead_0123456789abcdef', token: 'tk_1' });
    assert.deepEqual(ok, { status: 'sent', provider: 'ntfy', messageId: 'abc123' });
    assert.equal(got[0].url, '/aegis_lead_0123456789abcdef');
    assert.equal(got[0].headers.priority, '5');
    assert.equal(got[0].headers.click, msg.click);
    assert.equal(got[0].headers.authorization, 'Bearer tk_1');
    assert.equal(got[0].body, msg.body);
    const bad = await R.sendNtfy(msg, { url, topic: 'fail-topic-xxxxxxxxxxxxxxx' });
    assert.equal(bad.status, 'failed');
    assert.equal(got[1].headers.authorization, undefined);
    const skipped = await R.sendNtfy(msg, { url, topic: 'short' });
    assert.equal(skipped.status, 'skipped', 'a short, guessable topic is refused');
    assert.equal(got.length, 2);
  } finally {
    server.close();
  }
});

// ── the loop ─────────────────────────────────────────────────────────────
function harness({ rows, claims = {}, configured = {}, send = {} }) {
  const calls = { claim: [], record: [], push: [], agent: [], ack: [] };
  const deps = {
    now: () => new Date('2026-12-22T14:00:05Z'),
    expireClaims: async () => 0,
    due: async () => rows,
    claim: async (action, id) => {
      calls.claim.push(`${action}:${id}`);
      return claims[action] ?? { claimed: true, allowed: true, gate: { reason: 'ok' } };
    },
    record: async (...args) => {
      calls.record.push(args);
    },
    configured: { agent_email: true, push_1: true, push_2: true, auto_ack: true, ...configured },
    ackSha: 'a'.repeat(64),
    ackTemplateId: 'ack-en-v1',
    sendPush: async (m) => (calls.push.push(m), send.push ?? { status: 'sent', provider: 'ntfy', messageId: 'n1' }),
    sendAgentEmail: async (l) => (calls.agent.push(l.id), send.agent ?? { status: 'sent', provider: 'resend', messageId: 'e1' }),
    sendAutoAck: async (l) => {
      calls.ack.push(l.id);
      if (send.ackThrows) throw new Error('boom');
      return send.ack ?? { status: 'sent', provider: 'resend', messageId: 'e2' };
    },
  };
  return { deps, calls };
}
const row = (action, over = {}) => ({ action, lead_id: lead().id, lead: lead(), ...over });

await test('allowed claims are sent, then recorded sent with provider ids', async () => {
  const { deps, calls } = harness({ rows: [row('agent_email'), row('push_1'), row('auto_ack', { template_id: 'ack-en-v1' })] });
  const s = await R.runRouter(deps);
  assert.deepEqual(s, { due: 3, sent: 3, blocked: 0, failed: 0, skipped: 0, busy: 0 });
  assert.deepEqual(calls.record.map((r) => [r[0], r[2], r[3], r[4], r[5]]), [
    ['agent_email', 'sent', 'resend', 'e1', undefined],
    ['push_1', 'sent', 'ntfy', 'n1', undefined],
    ['auto_ack', 'sent', 'resend', 'e2', 'ack-en-v1'],
  ]);
});

await test('a refused claim sends nothing and records nothing (the DB already logged "blocked")', async () => {
  const { deps, calls } = harness({
    rows: [row('auto_ack', { template_id: 'ack-en-v1' })],
    claims: { auto_ack: { claimed: true, allowed: false, gate: { reason: 'suppressed' } } },
  });
  const s = await R.runRouter(deps);
  assert.equal(s.blocked, 1);
  assert.equal(calls.ack.length, 0);
  assert.equal(calls.record.length, 0);
});

await test('in-flight claim: skipped quietly; unconfigured sender: not even claimed', async () => {
  const { deps, calls } = harness({
    rows: [row('push_1'), row('agent_email')],
    claims: { agent_email: { claimed: false, reason: 'in_flight' } },
    configured: { push_1: false },
  });
  const s = await R.runRouter(deps);
  assert.equal(s.busy, 1);
  assert.equal(s.skipped, 1);
  assert.deepEqual(calls.claim, [`agent_email:${lead().id}`], 'push_1 never claimed while ntfy is not configured');
  assert.equal(calls.push.length + calls.agent.length, 0);
});

await test('auto-reply with another template id than the code: skipped, never claimed', async () => {
  const { deps, calls } = harness({ rows: [row('auto_ack', { template_id: 'ack-en-v0' })] });
  const s = await R.runRouter(deps);
  assert.equal(s.skipped, 1);
  assert.equal(calls.claim.length, 0);
});

await test('failed or throwing sends are counted; a failure is recorded as failed', async () => {
  const { deps, calls } = harness({
    rows: [row('push_1'), row('auto_ack', { template_id: 'ack-en-v1' })],
    send: { push: { status: 'failed', provider: 'ntfy', detail: '500' }, ackThrows: true },
  });
  const s = await R.runRouter(deps);
  assert.equal(s.failed, 2);
  assert.deepEqual(calls.record.map((r) => [r[0], r[2]]), [['push_1', 'failed']],
    'a crash after claiming leaves the claim; the DB expires it as failed (never resent)');
});

// ── auto-reply wording ──────────────────────────────────────────────────
const now = new Date('2026-12-22T15:00:00Z'); // Tuesday 10:00 ET
const ack = A.renderAutoAck({ full_name: 'Mary Q Person', channels: ['call', 'email'], staffed_now: true, callback_at: null }, now);

await test('auto-reply: greeting, callback line, booking link, public phone, no leftover placeholders', () => {
  assert.ok(ack.text.startsWith('Hello Mary,\n'));
  assert.ok(ack.text.includes(`I will call you from ${advisor.phone} as soon as I can today.`));
  assert.ok(ack.text.includes('https://www.aegissage.com/book'));
  assert.ok(!/\{[a-z_]+\}/.test(ack.text), 'every placeholder filled');
  assert.equal(ack.templateId, 'ack-en-v1');
});

await test('auto-reply: TPMO disclaimer with Bergen figures, named "in Bergen County, NJ"; no SHIP', () => {
  const bergen = tpmoCountsByArea['bergen-nj'];
  assert.ok(bergen, 'Bergen has a dated recount');
  assert.ok(ack.text.includes(
    `We do not offer every plan available in your area. Currently we represent ${bergen.organizationCount} organizations which offer ${bergen.productCount} products in Bergen County, NJ. Please contact Medicare.gov or 1-800-MEDICARE to get information on all of your options.`));
  assert.ok(ack.text.includes('not connected with or endorsed by the United States government'));
  assert.ok(!/\bSHIP\b|State Health Insurance Assistance/.test(ack.text));
});

await test('auto-reply: no plan talk, no "free", no promises, only the public phone number', () => {
  const body = ack.text.split('Aegis Sage is not connected')[0] + ack.subject;
  for (const banned of [/\bfree\b/i, /qualif/i, /eligib/i, /\bbest\b/i, /guarantee/i, /\$\s?\d/, /premium/i, /benefit/i,
    /\bsave\b|savings/i, /act now|limited time|last chance|hurry/i, /Aetna|Humana|United|Clover|Devoted|Wellpoint|Anthem|Horizon/i,
    /licensed medicare broker/i]) {
    assert.ok(!banned.test(body), `auto-reply must not match ${banned}`);
  }
  const phones = body.match(/\(?\d{3}\)?[ .-]\d{3}-\d{4}/g) ?? [];
  assert.ok(phones.length > 0 && phones.every((p) => p === advisor.phone), `only ${advisor.phone}: ${phones}`);
  assert.ok(ack.text.endsWith('TTY users can call 1-877-486-2048.'), 'disclaimer (with the Medicare TTY line) closes the email');
  assert.ok(ack.text.includes('licensed insurance broker'));
});

await test('auto-reply: after hours names the next business morning; email-only says email', () => {
  const fri = new Date('2026-12-25T23:30:00Z'); // Friday 18:30 ET
  const monday = { staffed_now: false, callback_at: '2026-12-28T14:00:00Z' };
  assert.equal(A.callbackWhen(monday, fri), 'Monday morning');
  assert.equal(A.callbackWhen({ staffed_now: false, callback_at: '2026-12-23T14:00:00Z' }, new Date('2026-12-22T23:30:00Z')), 'tomorrow morning');
  assert.equal(A.callbackWhen({ staffed_now: false, callback_at: '2026-12-22T14:00:00Z' }, new Date('2026-12-22T12:00:00Z')), 'later this morning');
  assert.equal(A.nextStep({ full_name: null, channels: ['call'], ...monday }, fri),
    `My office is closed right now. I will call you from ${advisor.phone} Monday morning.`);
  assert.equal(A.nextStep({ full_name: null, channels: ['email'], staffed_now: true, callback_at: null }, fri),
    'I will reply to you by email today.');
});

await test('auto-reply: odd names fall back to a plain greeting', () => {
  assert.equal(A.greeting('<script>alert(1)</script>'), 'Hello,');
  assert.equal(A.greeting(null), 'Hello,');
  assert.equal(A.greeting("  O'Neil  Smith"), "Hello O'Neil,");
  assert.equal(A.greeting('Ნინო'), 'Hello Ნინო,');
});

await test('auto-reply hash: stable, 64 hex, changes with any edit', () => {
  const h = A.autoAckSha256();
  assert.match(h, /^[0-9a-f]{64}$/);
  assert.equal(h, A.autoAckSha256());
  assert.notEqual(h, A.autoAckSha256({ ...A.CURRENT_AUTO_ACK, body: A.CURRENT_AUTO_ACK.body + ' ' }));
});

console.log(`\n${passed} lead-pipeline router checks passed.`);
