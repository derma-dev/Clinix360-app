// ============================================================
// Netlify Background Function: meta-webhook-background
// Called by meta-webhook only (POST /.netlify/functions/meta-webhook-background).
//
// Runs what meta-webhook used to run after its 200: the DB writes and the bot
// turn (reply delay, Gemini, reply). The -background name gives it 15 min
// instead of the 30 s a regular function gets; Netlify answers the caller 202
// at once (BACKGROUND_FUNCTION_FIX.md).
//
// The URL is public, so the body must carry Meta's own signature: meta-webhook
// forwards the raw body and X-Hub-Signature-256 unchanged, and it's checked
// again here. Meta's redelivery dedupe (the message id) still applies.
// ============================================================

import metaService from './utils/meta-service.js';

const { verifyMetaSignature, handleWebhook } = metaService;

export default async (req) => {
  const rawBody = await req.text();
  if (req.method !== 'POST' || !verifyMetaSignature(rawBody, req.headers.get('x-hub-signature-256'))) {
    console.error('[meta-webhook-background] rejected: not a POST with a valid Meta signature');
    return;
  }
  const t0 = Date.now();
  try {
    await handleWebhook(JSON.parse(rawBody || '{}'));
  } catch (err) {
    console.error('[meta-webhook-background] handleWebhook failed:', err.message);
  }
  console.log(`[meta-webhook-background] done in ${Date.now() - t0} ms`);
};
