// ============================================================
// Netlify Scheduled Function: bot-hourly
// Runs every hour, on the hour.
// Any mode (review R8): bot_events rows older than 90 days are deleted.
// Shadow or live (S11c P4): Clinix360 prices → settings.price_list (syncPrices, P9).
// Shadow mode: nothing else (drafts are reviewed in the console, review R7).
// Live mode:
// S6: open owner price questions → reminder (owner_remind_hours, default 2) or
// fallback (owner_fallback_hours, default 20) via runOwnerTimer.
// S2: a chat with no new message for chatbot_config.lead_quiet_hours (default 2)
// has settled → pushLead (a no-op when nothing new is due for that lead).
// Follow-ups (approved 2026-12-03): a chat with a phone but no location (or the reverse) gets
// follow-ups 6 h and 23 h after the customer's last message (runFollowup); a phone with still
// no location after 24 h goes to a random branch.
// Cron: "0 * * * *" (trigger it by hand from the Netlify UI for a quick test)
// ============================================================

const { schedule } = require('@netlify/functions');
const { createSupabaseClient, getBotConfig, pushLead, ownerQuestionOpen, runOwnerTimer, runFollowup, syncPrices } = require('./utils/meta-service');

// ponytail: only chats active in the 48 h before they went quiet are checked, so a
// push that keeps failing gives up after 2 days (we were emailed on the first failure).
const LOOKBACK_MS = 48 * 3600e3;
const LEAD_COLS = 'id,customer_name,branch_id,category,bot_state,created_at,source,instagram_user_id,facebook_user_id,whatsapp_user_id';

// Pure: [{lead_id, created_at}] → ids whose newest message is at least quietMs old.
function quietLeadIds(rows, now, quietMs) {
  const last = {};
  for (const m of rows) if (!last[m.lead_id] || m.created_at > last[m.lead_id]) last[m.lead_id] = m.created_at;
  return Object.keys(last).filter(id => now - Date.parse(last[id]) >= quietMs);
}

const handler = async () => {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) { console.error('[bot-hourly] missing env vars'); return { statusCode: 500 }; }
  // Review R8: the console's Activity page keeps 90 days. A failure only logs.
  try {
    const r = await fetch(`${url}/rest/v1/bot_events?created_at=lt.${new Date(Date.now() - 90 * 864e5).toISOString()}`,
                          { method: 'DELETE', headers: { apikey: key, Authorization: `Bearer ${key}` } });
    if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
  } catch (e) { console.error('[bot-hourly] bot_events clean-up failed:', e.message); }
  const cfg = (await getBotConfig()) || {};
  // S11c P4/P9: Clinix360 prices, any mode but off. A failure keeps the last list and
  // logs a bot_events row once a day (syncPrices), and never stops the work below.
  if (cfg.mode === 'shadow' || cfg.mode === 'live') {
    try { console.log('[bot-hourly] prices:', (await syncPrices()) || 'not set up'); }
    catch (e) { console.error('[bot-hourly] price sync failed:', e.message); }
  }
  if (cfg.mode !== 'live') return { statusCode: 200 };

  const get = async (path) => {
    const r = await fetch(`${url}/rest/v1/${path}`, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
    if (!r.ok) throw new Error(`${path.split('?')[0]} ${r.status} ${await r.text()}`);
    return r.json();
  };
  const db  = createSupabaseClient();
  const now = Date.now();

  // S6 first, so a chat that falls back now is pushed as owner_no_reply below,
  // not as quiet. Same query as ownerQuestionOpen.
  const open = await get('leads?bot_state->>handoff_reason=eq.kb_miss&bot_state->>owner_alert_msg_id=not.is.null' +
                         `&bot_state->>owner_answered_at=is.null&select=${LEAD_COLS}`);
  const timers = [];
  for (const lead of open) timers.push(await runOwnerTimer(db, lead, cfg, now));
  if (open.length) console.log(`[bot-hourly] open owner questions: ${open.length} → ${timers.filter(Boolean).join(', ') || 'none due'}`);

  // Follow-ups, before the quiet push so it reads the state they leave: chats the customer
  // wrote in within 48 h (the 24 h window + time to give up), bot still on.
  const wrote = await get(`lead_messages?created_at=gt.${new Date(now - 48 * 3600e3).toISOString()}&direction=in.(in,incoming)&select=lead_id`);
  const fids = [...new Set(wrote.map(m => m.lead_id))];
  if (fids.length) {
    const fleads = await get(`leads?id=in.(${fids.join(',')})&bot_active=eq.true&select=${LEAD_COLS},bot_active`);
    const done = [];
    for (const lead of fleads) done.push(await runFollowup(db, lead, cfg, now));
    console.log(`[bot-hourly] follow-ups: ${done.filter(Boolean).join(', ') || 'none due'}`);
  }

  const quietMs = Number(cfg.lead_quiet_hours ?? 2) * 3600e3;
  // ponytail: PostgREST caps a response at 1000 rows and the id list rides in the
  // URL; fine at this clinic's DM volume, page both if it grows.
  const rows = await get(`lead_messages?created_at=gt.${new Date(now - quietMs - LOOKBACK_MS).toISOString()}&select=lead_id,created_at`);
  const ids = quietLeadIds(rows, now, quietMs);
  if (!ids.length) return { statusCode: 200 };
  const leads = await get(`leads?id=in.(${ids.join(',')})&select=${LEAD_COLS}`);

  let pushed = 0;
  // A chat still waiting on the owner hasn't settled (S6).
  for (const lead of leads) if (!ownerQuestionOpen(lead.bot_state) && await pushLead(db, lead, cfg, true)) pushed++;
  console.log(`[bot-hourly] quiet chats: ${leads.length}, pushed: ${pushed}`);
  return { statusCode: 200 };
};

exports.handler = schedule('0 * * * *', handler);
exports.quietLeadIds = quietLeadIds;
