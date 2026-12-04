// Checks for meta-webhook's handoff to meta-webhook-background (BACKGROUND_FUNCTION_FIX.md).
// Run: node netlify/functions/utils/meta-webhook.test.mjs
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

process.env.META_APP_SECRET = 'test-secret';
const { default: webhook } = await import('../meta-webhook.mjs');
const { default: background } = await import('../meta-webhook-background.mjs');

const body = JSON.stringify({ object: 'none' });   // handleWebhook ignores it: no DB, no sends
const sig = 'sha256=' + crypto.createHmac('sha256', 'test-secret').update(body, 'utf8').digest('hex');
const post = (url, s = sig) => new Request(url, { method: 'POST', body, headers: { 'x-hub-signature-256': s } });

// The webhook: what it hands off, and when it runs the turn itself.
for (const [name, reply, inline] of [
  ['202 from the background function', async () => new Response(null, { status: 202 }), false],
  ['timeout (may be running)',          async () => { throw Object.assign(new Error('t'), { name: 'TimeoutError' }); }, false],
  ['500',                               async () => new Response('x', { status: 500 }), true],
  ['network error',                     async () => { throw new TypeError('fetch failed'); }, true],
]) {
  let sent, waited = false;
  global.fetch = async (url, opts) => { sent = { url: String(url), opts }; return reply(); };
  const res = await webhook(post('https://staging--site.netlify.app/webhook/meta'), { waitUntil: () => { waited = true; } });
  assert.equal(res.status, 200, name);
  assert.equal(sent.url, 'https://staging--site.netlify.app/.netlify/functions/meta-webhook-background', 'same host: ' + name);
  assert.equal(sent.opts.body, body, 'raw body forwarded unchanged');
  assert.equal(sent.opts.headers['x-hub-signature-256'], sig, "Meta's signature forwarded");
  assert.equal(waited, inline, 'inline run: ' + name);
}

// A forged request never reaches the handoff.
let called = false;
global.fetch = async () => { called = true; };
assert.equal((await webhook(post('https://x/webhook/meta', 'sha256=bad'), { waitUntil() {} })).status, 403);
assert.equal(called, false);

// The background function: Meta's signature again, or nothing runs.
const logs = [];
const log = console.log, err = console.error;
console.log = (...a) => logs.push(a.join(' '));
console.error = (...a) => logs.push(a.join(' '));
await background(post('https://x/.netlify/functions/meta-webhook-background', 'sha256=bad'));
await background(post('https://x/.netlify/functions/meta-webhook-background'));
console.log = log; console.error = err;
assert.match(logs[0], /rejected/);
assert.ok(logs.some(l => /Ignoring unsupported payload/.test(l)), 'a signed body is processed');
assert.ok(logs.some(l => /done in \d+ ms/.test(l)));

console.log('meta-webhook: all checks passed');
