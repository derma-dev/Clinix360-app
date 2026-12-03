// ============================================================
// DSkin Cashup — Main Application
// ============================================================

let db;
let _clockInterval = null;

function startLiveClock() {
  const el = document.getElementById('cashup-live-time');
  if (!el) return;
  function tick() {
    const now = new Date();
    el.textContent = now.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' });
  }
  tick();
  if (_clockInterval) clearInterval(_clockInterval);
  _clockInterval = setInterval(tick, 1000);
}

function stopLiveClock() {
  if (_clockInterval) { clearInterval(_clockInterval); _clockInterval = null; }
  const el = document.getElementById('cashup-live-time');
  if (el) el.textContent = '';
}
let state = {
  branches: [],
  currentBranch: null,
  activeDate: null,
  isAdmin: false,
  cameFromAdmin: false,
  autocompleteData: { products: [], staff: [], names: [] },
  commentRules: [],
  chatbotConfig: null,
  staffList: [],
  existingSummaryId: null,
  lastCalculatedClosing: 0,
  openingBalance: 0,
  // Payment modes available for sales entries — admin-editable, loaded from DB.
  // 'cash' is required (the cash/non-cash split depends on it).
  paymentModes: [
    { code: 'cash', label: 'Cash' },
    { code: 'scan', label: 'Scan' },
    { code: 'upi', label: 'UPI' },
    { code: 'icici_machine', label: 'ICICI Machine' },
    { code: 'pinelab', label: 'PINELAB' },
    { code: 'bajaj_finance', label: 'Bajaj Finance' },
    { code: 'savein', label: 'SaveIN' },
    { code: 'cheque', label: 'Cheque' },
  ],
};

// Areas not in use since the chatbot-as-a-service pivot (Q3): greyed out and can't be opened.
// Nothing is deleted and no data is touched. Remove a name to turn that area back on.
// 'branch' = the whole branch dashboard (Daily Cashup, Emails, Leads inbox); the rest are admin tabs
// (data-tab) or admin cards (data-area).
const OFF_AREAS = ['branch', 'leads', 'reports', 'notifications', 'performance'];

function markOffAreas(root = document) {
  OFF_AREAS.forEach(a => root.querySelectorAll(`[data-tab="${a}"], [data-area="${a}"]`).forEach(el => { el.inert = true; }));
}

// ============================================================
// ROUTING + SESSION PERSISTENCE
// Keeps the user logged in and on the same page across refresh,
// and gives every page a real URL (browser back/forward works).
// ============================================================
const SESSION_KEY = 'clinix_session';
const SESSION_TTL_MS = 24 * 60 * 60 * 1000; // auto sign-out after 24h

function saveSession(auth, branchId) {
  try {
    localStorage.setItem(SESSION_KEY, JSON.stringify({ auth, branchId: branchId || null, ts: Date.now() }));
  } catch (e) {}
}
function loadSession() {
  try {
    const s = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
    if (!s) return null;
    if (Date.now() - (s.ts || 0) > SESSION_TTL_MS) { clearSession(); return null; }
    return s;
  } catch (e) { return null; }
}
function clearSession() {
  try { localStorage.removeItem(SESSION_KEY); } catch (e) {}
}

// Update the URL hash without re-triggering the router (counter handles
// multiple synchronous setRoute calls from nested navigation).
let _suppressHash = 0;
function setRoute(hash) {
  if (location.hash === hash) return;
  _suppressHash++;
  location.hash = hash;
}

function showHome() {
  unsubscribeInbox();
  unsubscribeAdminChat();
  state.currentBranch = null;
  state.isAdmin = false;
  state.cameFromAdmin = false;
  showScreen('home');
  setRoute('#/');
}

async function logout() {
  clearSession();
  await db.auth.signOut();
  showHome();
}

function restoreBranchContext(sess) {
  if (!sess || !sess.branchId) return false;
  const b = state.branches.find(x => x.id === sess.branchId);
  if (!b) return false;
  state.currentBranch = b;
  state.isAdmin = sess.auth === 'admin';
  return true;
}

// Render the correct screen from the current URL hash. Runs on first load
// (to restore where the user was) and on browser back/forward.
async function routeFromHash() {
  const raw = (location.hash || '').replace(/^#\/?/, '');
  const parts = raw.split('/').filter(Boolean);
  const root = parts[0] || '';
  const sess = loadSession();

  if (root === 'admin') {
    if (!sess || sess.auth !== 'admin') { showHome(); return; }
    state.isAdmin = true;
    await openAdminPanel();
    const tab = parts[1] || 'overview';
    if (tab !== 'overview') switchAdminTab(tab);
    return;
  }
  if (root === 'branch') {
    if (!restoreBranchContext(sess)) { showHome(); return; }
    if (!state.activeDate) state.activeDate = getISTDate();
    await openDashboard();
    const page = parts[1] || 'cashup';
    if (page !== 'cashup') switchBranchTab(page);
    return;
  }
  if (root === 'cashup') {
    if (!restoreBranchContext(sess)) { showHome(); return; }
    const date = parts[1] || getISTDate();
    state.activeDate = date;
    await openDashboard();       // so "back" from the form lands on the dashboard
    await openCashupForm(date);
    return;
  }
  // No/unknown hash → resume an active session if present, else show home.
  if (sess && sess.auth === 'admin') { state.isAdmin = true; await openAdminPanel(); return; }
  if (restoreBranchContext(sess)) { if (!state.activeDate) state.activeDate = getISTDate(); await openDashboard(); return; }
  showHome();
}

// Branch side-panel tab switching (Daily Cashup / Emails / Leads)
function activateBranchTab(page) {
  document.querySelectorAll('.branch-tab').forEach(t => t.classList.remove('active'));
  document.querySelectorAll('[data-btab]').forEach(b => b.classList.remove('active'));
  document.getElementById('branch-tab-' + page)?.classList.add('active');
  document.querySelectorAll('[data-btab="' + page + '"]').forEach(b => b.classList.add('active'));
}
function switchBranchTab(page) {
  activateBranchTab(page);
  setRoute('#/branch/' + page);
  if (page === 'leads') loadLeadsTab();
}

// Admin tab switching (global so the router can restore a tab on refresh)
function switchAdminTab(tab) {
  if (OFF_AREAS.includes(tab)) return;   // e.g. an old #/admin/leads link
  document.querySelectorAll('.admin-tab').forEach(t => t.classList.remove('active'));
  document.querySelectorAll('.sidebar-item[data-tab]').forEach(b => b.classList.remove('active'));
  document.querySelectorAll('.bottom-nav-item[data-tab]').forEach(b => b.classList.remove('active'));
  const tabEl = document.getElementById('admin-tab-' + tab);
  if (tabEl) tabEl.classList.add('active');
  document.querySelectorAll('[data-tab="' + tab + '"]').forEach(b => b.classList.add('active'));
  if (tab === 'leads') loadAdminLeads();
  if (tab === 'reports') initReportsTab();
  if (tab === 'notifications') loadAdminAlerts();
  if (tab === 'activity') loadActivity();
  if (tab === 'review') loadReview();
  if (tab === 'settings') { loadAutomations(); renderPaymentModesList(); loadIntegrations(); loadCommentRules(); loadChatbotConfig(); loadKbCandidates(); }
  setRoute('#/admin/' + tab);
}

// ============================================================
// LEAD HUB — Unified Inbox
// ============================================================

let _leads = [];
let _activeLeadId = null;
let _leadsTabBound = false;
let _leadsLastMsg = {};
let _leadsUnread  = {};
let _leadsSourceFilter = 'all';
let _leadsCategoryFilter = 'all';   // chatbot Step 11 (D2) — bot-filed categories

async function loadLeadsTab() {
  const list = document.getElementById('leads-list');
  if (list) list.innerHTML = '<div class="skel-stack" style="padding:14px">'
    + '<div class="skel" style="height:56px"></div>'
    + '<div class="skel" style="height:56px"></div>'
    + '<div class="skel" style="height:56px"></div>'
    + '<div class="skel" style="height:56px"></div></div>';

  if (!_leadsTabBound) {
    _leadsTabBound = true;
    bindLeadsToggle();
    bindCategoryToggle();
    document.getElementById('btn-takeover')?.addEventListener('click', () => takeoverConversation(_activeLeadId));
    document.getElementById('btn-lead-back')?.addEventListener('click', closeLeadDetail);
    document.getElementById('leads-backdrop')?.addEventListener('click', closeLeadDetail);
    document.getElementById('btn-convo-log')?.addEventListener('click', sendLeadMessage);
    document.getElementById('leads-convo-input')?.addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendLeadMessage(); }
    });
  }

  subscribeInbox(state.currentBranch?.id);   // live inbox (no-op until DB realtime is enabled)

  const { data: leads, error } = await db
    .from('leads')
    .select('id, customer_name, source, status, created_at, branch_id, category, bot_active, bot_state')
    .eq('branch_id', state.currentBranch.id)
    .order('created_at', { ascending: false });

  if (error) {
    console.error('[leads query]', error.message);
    if (list) list.innerHTML = `<p style="color:var(--danger);padding:16px;font-size:13px;text-align:center">${esc(error.message)}</p>`;
    return;
  }

  _leads = leads || [];

  if (!_leads.length) {
    _leadsLastMsg = {};
    _leadsUnread  = {};
    applyLeadsFilter();
    return;
  }

  // Fetch last message + unread counts in a single query
  const { data: msgs } = await db
    .from('lead_messages')
    .select('lead_id, message, direction, created_at, is_seen')
    .in('lead_id', _leads.map(l => l.id))
    .order('created_at', { ascending: false });

  const lastMsg     = {};
  const unreadCount = {};
  (msgs || []).forEach(m => {
    if (!lastMsg[m.lead_id]) lastMsg[m.lead_id] = m;
    if (['in', 'incoming'].includes(m.direction) && !m.is_seen) {
      unreadCount[m.lead_id] = (unreadCount[m.lead_id] || 0) + 1;
    }
  });

  _leadsLastMsg = lastMsg;
  _leadsUnread  = unreadCount;
  applyLeadsFilter();
}

function renderConversationList(leads, lastMsg, unreadCount = {}) {
  const list = document.getElementById('leads-list');
  if (!list) return;

  if (!leads.length) {
    list.innerHTML = `
      <div class="leads-empty-state">
        <div class="leads-empty-icon"><svg class="icon" aria-hidden="true"><use href="#i-inbox"/></svg></div>
        <div class="leads-empty-title">No leads yet</div>
        <div class="leads-empty-sub">Messages from Instagram, Facebook and WhatsApp will appear here</div>
      </div>`;
    return;
  }

  list.innerHTML = leads.map(lead => {
    const count   = unreadCount[lead.id] || 0;
    const src     = (lead.source || '').toLowerCase();
    const text    = lastMsg[lead.id]?.message || '';
    const concern = text
      ? `<span class="lead-concern-text">${esc(text.slice(0, 64))}${text.length > 64 ? '…' : ''}</span>`
      : `<span class="lead-concern-none">No messages yet</span>`;
    // Bot-filed non-lead categories get a visible tag (chatbot Step 11, D2) —
    // staff must see why a conversation is parked as collab/sales/misc.
    const cat = lead.category && lead.category !== 'lead'
      ? `<span class="lead-cat-tag cat-${esc(lead.category)}">${esc(CATEGORY_LABELS[lead.category] || lead.category)}</span>`
      : '';
    // Handoff alert badge (D18, Step 13 — the dashboard half; email is Step 18):
    // emergency and kb_miss handoffs are the two reasons staff must look now.
    const hr   = lead.bot_state?.handoff_reason;
    const alertTag = hr === 'emergency' ? '<span class="lead-cat-tag cat-emergency">Emergency</span>'
                   : hr === 'kb_miss'    ? '<span class="lead-cat-tag cat-kb_miss">Bot didn’t know</span>'
                   // S12b G1: the customer got the hold line; staff answer instead.
                   : hr === 'guard'      ? '<span class="lead-cat-tag cat-kb_miss">Reply held back</span>'
                   : '';

    return `
    <div class="lead-card ${count > 0 ? 'has-unread' : ''}" data-lead-id="${esc(lead.id)}" onclick="openLeadDetail('${esc(lead.id)}')">
      <span class="lead-cell lead-date">${formatConvoTime(lead.created_at)}</span>
      <span class="lead-cell lead-name">
        <span class="conv-platform-icon sm ${esc(src)}">${sourceBadgeInner(src)}</span>
        <span class="lead-name-text">${esc(leadDisplayName(lead.customer_name) || 'Lead')}</span>
        ${cat}
        ${alertTag}
        ${count > 0 ? '<span class="lead-unread-dot"></span>' : ''}
      </span>
      <span class="lead-cell lead-concern">${concern}</span>
    </div>`;
  }).join('');
}

// Platform toggle (All / Instagram / Facebook / WhatsApp) filters the leads table
// by source without refetching — reuses the cached last-message map from loadLeadsTab.
function bindLeadsToggle() {
  const tog = document.getElementById('leads-platform-toggle');
  if (!tog || tog.dataset.bound) return;
  tog.dataset.bound = '1';
  tog.addEventListener('click', e => {
    const btn = e.target.closest('.plat-btn');
    if (!btn) return;
    tog.querySelectorAll('.plat-btn').forEach(b => b.classList.toggle('active', b === btn));
    _leadsSourceFilter = btn.dataset.src;
    applyLeadsFilter();
  });
}

function applyLeadsFilter() {
  const filtered = _leads
    .filter(l => _leadsSourceFilter === 'all' || (l.source || '').toLowerCase() === _leadsSourceFilter)
    .filter(l => {
      if (_leadsCategoryFilter === 'all') return true;
      // 'Leads' = everything NOT filed as a non-lead category — this includes
      // pre-bot rows where category is null.
      if (_leadsCategoryFilter === 'lead') return !l.category || l.category === 'lead';
      return l.category === _leadsCategoryFilter;
    });
  renderConversationList(filtered, _leadsLastMsg, _leadsUnread);
}

// Category toggle (All / Leads / Collab / Sales / Misc) — chatbot Step 11 (D2):
// the bot files collab/sales/misc conversations under leads.category after one
// canned reply; staff filter them out of the lead flow here. Mirrors the
// platform toggle's binder.
const CATEGORY_LABELS = { collaboration: 'Collab', sales_pitch: 'Sales', misc: 'Misc' };

function bindCategoryToggle() {
  const tog = document.getElementById('leads-category-toggle');
  if (!tog || tog.dataset.bound) return;
  tog.dataset.bound = '1';
  tog.addEventListener('click', e => {
    const btn = e.target.closest('.plat-btn');
    if (!btn) return;
    tog.querySelectorAll('.plat-btn').forEach(b => b.classList.toggle('active', b === btn));
    _leadsCategoryFilter = btn.dataset.cat;
    applyLeadsFilter();
  });
}

function openLeadDetail(leadId) {
  const lead = _leads.find(l => l.id === leadId);
  if (!lead) return;

  document.querySelectorAll('.lead-card').forEach(c => c.classList.remove('active'));
  document.querySelector(`.lead-card[data-lead-id="${leadId}"]`)?.classList.add('active');

  const src   = (lead.source || '').toLowerCase();

  document.getElementById('lead-detail-name').textContent  = leadDisplayName(lead.customer_name);

  const avatar = document.getElementById('lead-header-avatar');
  if (avatar) { avatar.innerHTML = sourceBadgeInner(src); avatar.className = 'conv-header-avatar ' + src; }

  const platformLabel = document.getElementById('lead-platform-label');
  if (platformLabel) platformLabel.textContent = lead.source || '';

  _activeLeadId = leadId;
  refreshTakeoverButtons();
  markConversationSeen(leadId);

  document.getElementById('leads-convo-log').innerHTML = '';
  document.getElementById('leads-detail-empty').style.display   = 'none';
  document.getElementById('leads-detail-content').style.display = 'flex';
  document.getElementById('leads-detail-col').classList.add('active');
  loadLeadMessages(leadId);
}

function closeLeadDetail() {
  _activeLeadId = null;
  document.getElementById('leads-detail-empty').style.display   = 'flex';
  document.getElementById('leads-detail-content').style.display = 'none';
  document.getElementById('leads-detail-col').classList.remove('active');
  document.querySelectorAll('.lead-card').forEach(c => c.classList.remove('active'));
}

async function markConversationSeen(leadId) {
  const card = document.querySelector(`.lead-card[data-lead-id="${leadId}"]`);
  if (card) {
    card.classList.remove('has-unread');
    card.querySelector('.lead-unread-dot')?.remove();
  }

  await db
    .from('lead_messages')
    .update({ is_seen: true, seen_at: new Date().toISOString() })
    .eq('lead_id', leadId)
    .in('direction', ['in', 'incoming'])
    .eq('is_seen', false);
}

async function loadLeadMessages(leadId) {
  const log = document.getElementById('leads-convo-log');
  if (!log) return;

  const { data, error } = await db
    .from('lead_messages')
    .select('id, direction, message, created_at, is_bot')
    .eq('lead_id', leadId)
    .order('created_at', { ascending: true });

  // The user may have switched conversation while this fetch was in flight —
  // don't paint a stale thread into the now-active convo window.
  if (_activeLeadId !== leadId) return;

  if (error) {
    console.error('[lead_messages query]', error.message);
    log.innerHTML = `<div class="leads-convo-empty">${esc(error.message)}</div>`;
    return;
  }

  if (!data || !data.length) {
    log.innerHTML = '<div class="leads-convo-empty">No messages yet</div>';
    return;
  }

  const lead = _leads.find(l => l.id === leadId);
  log.innerHTML = renderThreadHtml(data, lead);
  log.scrollTop = log.scrollHeight;

  // Sync the inbox card preview with the real last message. The left list builds
  // its preview once at tab load and isn't realtime, so a message that arrived
  // after that load leaves the card showing a stale (or "No messages") preview.
  // Opening the convo re-queries fresh here — use it to correct the card.
  syncCardPreview(leadId, data[data.length - 1]);
}

// Update a table row's Concern cell from a fresh message (or clear it).
function syncCardPreview(leadId, msg) {
  const card = document.querySelector(`.lead-card[data-lead-id="${leadId}"]`);
  if (!card || !msg) return;
  const text = (msg.message || '').slice(0, 64);
  const cell = card.querySelector('.lead-concern');
  if (cell) cell.innerHTML = `<span class="lead-concern-text">${esc(text)}${(msg.message || '').length > 64 ? '…' : ''}</span>`;
}

async function sendLeadMessage() {
  if (!_activeLeadId) return;
  const input = document.getElementById('leads-convo-input');
  const body  = input.value.trim();
  if (!body) return;

  const leadId = _activeLeadId;

  // Optimistic UI: show the bubble + clear the input immediately, then send
  // in the background. Reconcile the bubble's state when the request settles.
  input.value  = '';
  const bubble = appendOutgoingBubble(body);
  if (bubble) bubble.dataset.sentKey = `${leadId}|${body}`;   // mark so the realtime echo finds it, not a dup

  try {
    const res = await fetch('/.netlify/functions/meta-send', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json', ...(await _authHeader()) },
      body:    JSON.stringify({ leadId, message: body }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not send message.');

    markBubbleSent(bubble);
    syncCardPreview(leadId, { message: body, direction: 'outgoing', created_at: new Date().toISOString() });
    // A staff reply IS a takeover (D12 — meta-send flipped bot_active server-side);
    // mirror it locally so the Take-over button hides immediately.
    const l = _leads.find(x => x.id === leadId);
    if (l) l.bot_active = false;
    refreshTakeoverButtons();
  } catch (err) {
    console.error('Send message error:', err);
    markBubbleFailed(bubble);
    showToast(err.message || 'Could not send message.', 'error');
  }
}

// ── Chatbot takeover (D12, checklist Step 10) ──
// Replying already takes over (the meta-send guard); this button is the
// shortcut for "I'm about to reply, silence the bot now". Sticky server-side —
// nothing ever flips bot_active back on for an existing lead.
async function takeoverConversation(leadId) {
  if (!leadId) return;
  const { error } = await db.from('leads').update({ bot_active: false }).eq('id', leadId);
  if (error) { showToast('Could not take over — try again', 'error'); return; }
  const l = _leads.find(x => x.id === leadId) || _adminLeadsAll.find(x => x.id === leadId);
  if (l) l.bot_active = false;
  refreshTakeoverButtons();
  showToast('Bot paused — you have this conversation');
}

// Show the Take-over button only where the open conversation has the bot on.
function refreshTakeoverButtons() {
  const lead = _leads.find(l => l.id === _activeLeadId)
            || _adminLeadsAll.find(l => l.id === _adminChatLeadId);
  const show = !!lead?.bot_active ? '' : 'none';
  document.getElementById('btn-takeover')?.style.setProperty('display', show);
  document.getElementById('btn-admin-takeover')?.style.setProperty('display', show);
}

// Append an outgoing bubble in a pending ("Sending…") state. Returns the node.
// `log` defaults to the branch inbox; the admin chat modal passes its own log.
function appendOutgoingBubble(text, log = document.getElementById('leads-convo-log')) {
  if (!log) return null;
  log.querySelector('.leads-convo-empty')?.remove();

  const wrap = document.createElement('div');
  wrap.className = 'leads-convo-msg outgoing convo-msg-anim sending';
  wrap.innerHTML = `
    <div class="convo-msg-body">
      <div class="leads-convo-msg-text"></div>
      <div class="leads-convo-msg-meta">Sending…</div>
    </div>`;
  wrap.querySelector('.leads-convo-msg-text').textContent = text; // textContent = XSS-safe
  log.appendChild(wrap);
  log.scrollTop = log.scrollHeight;
  return wrap;
}

function markBubbleSent(bubble) {
  if (!bubble) return;
  bubble.classList.remove('sending');
  const meta = bubble.querySelector('.leads-convo-msg-meta');
  if (meta) meta.textContent = new Date().toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true });
}

function markBubbleFailed(bubble) {
  if (!bubble) return;
  bubble.classList.remove('sending');
  bubble.classList.add('send-failed');
  const meta = bubble.querySelector('.leads-convo-msg-meta');
  if (meta) meta.textContent = 'Failed — not sent';
}

// Build the chat thread HTML for a message list (pure). Shared by the branch
// inbox (loadLeadMessages), the admin Leads chat modal (loadAdminChat), and the
// realtime appender. Each bubble comes from _messageBubbleHtml; this wrapper
// layers the date separators between bubbles. When the bot handed the
// conversation to staff, the summary card replaces the thread and the raw
// messages collapse behind one click — expanded by default for medical (D11).
function renderThreadHtml(data, lead) {
  let lastDate = null;
  const html = data.map(m => {
    const msgDate   = m.created_at.split('T')[0];
    const separator = msgDate !== lastDate
      ? `<div class="convo-date-sep"><span>${formatDateSeparator(msgDate)}</span></div>`
      : '';
    lastDate = msgDate;
    return separator + _messageBubbleHtml(m, lead);
  }).join('');

  const bs = lead?.bot_state;
  if (!bs?.handoff_summary) return html;
  const urgent = ['medical', 'emergency'].includes(bs.handoff_reason);
  return `
    <div class="bot-handoff-card${urgent ? ' is-urgent' : ''}">
      <div class="bot-handoff-head">Bot handed off to staff${bs.handoff_reason ? ` <span class="tag bot-handoff-reason">${esc(bs.handoff_reason)}</span>` : ''}</div>
      <div class="bot-handoff-body">${esc(bs.handoff_summary)}</div>
    </div>
    <details class="bot-raw-thread"${urgent ? ' open' : ''}>
      <summary>Show full conversation</summary>
      ${html}
    </details>`;
}

// One message bubble (no date separator). renderThreadHtml layers separators on
// top; the realtime appender uses this directly so a live-arriving bubble doesn't
// render a redundant "Today" divider before itself.
function _messageBubbleHtml(m, lead) {
  if (m.draft) return _draftBubbleHtml(m.draft);   // Bot review's shadow drafts (threadWithDrafts)
  const src        = (lead?.source || '').toLowerCase();
  const isIncoming  = ['in', 'incoming'].includes(m.direction);
  const timeStr     = new Date(m.created_at).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true });
  return `
    <div class="leads-convo-msg ${isIncoming ? 'incoming' : 'outgoing'} convo-msg-anim" data-msg-id="${esc(String(m.id || ''))}">
      ${isIncoming ? `<div class="convo-msg-avatar ${esc(src)}">${sourceBadgeInner(src)}</div>` : ''}
      <div class="convo-msg-body">
        <div class="leads-convo-msg-text">${esc(m.message)}</div>
        <div class="leads-convo-msg-meta">${m.is_bot ? '<span class="bot-tag" title="Sent by the assistant">Bot</span>' : ''}${timeStr}</div>
      </div>
    </div>`;
}

// ============================================================
// ADMIN — Leads pipeline (cross-branch: KPIs + table + chat)
// ============================================================

let _adminLeadsAll   = [];
let _adminLeadsBound = false;

function sourceLabel(src) {
  return src === 'instagram' ? 'IG' : src === 'facebook' ? 'FB' : src === 'whatsapp' ? 'WA'
       : (src || '?').slice(0, 2).toUpperCase();
}
function sourceLabelFull(src) {
  return src === 'instagram' ? 'Instagram' : src === 'facebook' ? 'Facebook' : src === 'whatsapp' ? 'WhatsApp'
       : src ? src.charAt(0).toUpperCase() + src.slice(1) : 'Other';
}

// Inner markup for a platform badge: brand PNG for the 3 social platforms,
// otherwise the 2-letter fallback (Walk-in, Google, Referral, …).
function sourceBadgeInner(src) {
  const s = (src || '').toLowerCase();
  if (s === 'instagram' || s === 'facebook' || s === 'whatsapp') {
    return `<img class="platform-icon-img" src="assets/icons8-${s}-48.png" alt="${sourceLabelFull(s)}">`;
  }
  return esc(sourceLabel(s));
}
function branchName(id) {
  return (state.branches || []).find(b => b.id === id)?.name || '—';
}

async function loadAdminLeads() {
  const table = document.getElementById('leads-admin-table');
  if (table) table.innerHTML = '<div class="loading-wrap" style="padding:24px"><div class="spinner"></div></div>';

  if (!_adminLeadsBound) {
    _adminLeadsBound = true;
    ['leads-filter-branch', 'leads-filter-source', 'leads-filter-status'].forEach(id =>
      document.getElementById(id)?.addEventListener('change', applyLeadsFilters));
    document.getElementById('leads-filter-search')?.addEventListener('input', applyLeadsFilters);
  }

  // Only columns proven present in the live DB (mirrors the branch inbox query).
  const { data, error } = await db
    .from('leads')
    .select('id, customer_name, source, status, created_at, branch_id, category, bot_active, bot_state')
    .order('created_at', { ascending: false });

  if (error) {
    console.error('[admin leads]', error.message);
    if (table) table.innerHTML = `<p style="color:var(--danger);padding:16px;font-size:13px;text-align:center">${esc(error.message)}</p>`;
    return;
  }

  _adminLeadsAll = data || [];
  populateLeadsFilterOptions(_adminLeadsAll);
  applyLeadsFilters();
}

function populateLeadsFilterOptions(leads) {
  const branchSel = document.getElementById('leads-filter-branch');
  if (branchSel && branchSel.options.length <= 1) {
    (state.branches || []).forEach(b => {
      const o = document.createElement('option');
      o.value = b.id; o.textContent = b.name;
      branchSel.appendChild(o);
    });
  }
  const srcSel = document.getElementById('leads-filter-source');
  if (srcSel) {
    const have = new Set(Array.from(srcSel.options).map(o => o.value));
    [...new Set(leads.map(l => (l.source || '').toLowerCase()).filter(Boolean))].forEach(s => {
      if (have.has(s)) return;
      const o = document.createElement('option');
      o.value = s; o.textContent = sourceLabelFull(s);
      srcSel.appendChild(o);
    });
  }
}

function applyLeadsFilters() {
  const branch = document.getElementById('leads-filter-branch')?.value || '';
  const source = document.getElementById('leads-filter-source')?.value || '';
  const status = document.getElementById('leads-filter-status')?.value || '';
  const q      = (document.getElementById('leads-filter-search')?.value || '').trim().toLowerCase();

  // KPIs reflect branch/source/search (NOT status — so the status funnel stays meaningful);
  // the table applies the status filter on top.
  const kpiSet = _adminLeadsAll.filter(l =>
    (!branch || l.branch_id === branch) &&
    (!source || (l.source || '').toLowerCase() === source) &&
    (!q || (l.customer_name || '').toLowerCase().includes(q)));
  const tableSet = kpiSet.filter(l => !status || (l.status || 'new').toLowerCase() === status);

  renderLeadsKpis(kpiSet);
  renderLeadsTable(tableSet);
  const countEl = document.getElementById('leads-admin-count');
  if (countEl) countEl.textContent = tableSet.length ? String(tableSet.length) : '';
}

function leadKpiTile(label, value) {
  return `<div class="leads-kpi-tile"><div class="leads-kpi-value">${esc(String(value))}</div><div class="leads-kpi-label">${esc(label)}</div></div>`;
}

function renderLeadsKpis(leads) {
  const grid = document.getElementById('leads-kpi-grid');
  if (!grid) return;
  const total = leads.length;
  const by = { new: 0, contacted: 0, converted: 0, lost: 0 };
  const bySource = {};
  leads.forEach(l => {
    const s = (l.status || 'new').toLowerCase();
    by[s] = (by[s] || 0) + 1;
    const src = (l.source || 'other').toLowerCase();
    bySource[src] = (bySource[src] || 0) + 1;
  });
  const conv  = total ? Math.round((by.converted / total) * 100) : 0;
  const chips = Object.keys(bySource).sort().map(s =>
    `<span class="leads-src-chip"><span class="conv-platform-icon ${esc(s)}">${sourceBadgeInner(s)}</span>${bySource[s]}</span>`).join('');

  grid.innerHTML = `
    ${leadKpiTile('Total leads', total)}
    ${leadKpiTile('New', by.new || 0)}
    ${leadKpiTile('Converted', by.converted || 0)}
    ${leadKpiTile('Conversion', conv + '%')}
    <div class="leads-kpi-tile leads-kpi-sources">
      <div class="leads-kpi-label">By source</div>
      <div class="leads-src-chips">${chips || '<span class="item-note">None</span>'}</div>
    </div>`;
}

function renderLeadsTable(leads) {
  const wrap = document.getElementById('leads-admin-table');
  if (!wrap) return;

  if (!leads.length) {
    wrap.innerHTML = `
      <div class="leads-empty-state">
        <div class="leads-empty-icon"><svg class="icon" aria-hidden="true"><use href="#i-inbox"/></svg></div>
        <div class="leads-empty-title">No leads found</div>
        <div class="leads-empty-sub">Try clearing the filters. New messages from Instagram, Facebook and WhatsApp land here automatically.</div>
      </div>`;
    return;
  }

  const statuses = ['new', 'contacted', 'converted', 'lost'];
  wrap.innerHTML = `
  <table class="leads-table">
    <thead><tr>
      <th>Name</th><th>Source</th><th>Branch</th><th>Status</th><th>Received</th><th></th>
    </tr></thead>
    <tbody>
    ${leads.map(l => {
      const src  = (l.source || '').toLowerCase();
      const st   = (l.status || 'new').toLowerCase();
      const opts = statuses.map(s => `<option value="${s}"${s === st ? ' selected' : ''}>${s.charAt(0).toUpperCase() + s.slice(1)}</option>`).join('');
      return `
      <tr>
        <td class="lt-name">${esc(leadDisplayName(l.customer_name) || 'Lead')}</td>
        <td><span class="conv-platform-icon ${esc(src)}">${sourceBadgeInner(src)}</span></td>
        <td class="lt-branch">${esc(branchName(l.branch_id))}</td>
        <td><select class="lead-status-select st-${esc(st)}" onchange="updateLeadStatus('${esc(l.id)}', this.value)">${opts}</select></td>
        <td class="lt-time">${esc(formatConvoTime(l.created_at))}</td>
        <td><button class="lead-chat-btn" onclick="openAdminChat('${esc(l.id)}')" aria-label="Open chat"><svg class="icon" aria-hidden="true"><use href="#i-inbox"/></svg></button></td>
      </tr>`;
    }).join('')}
    </tbody>
  </table>`;
}

async function updateLeadStatus(leadId, status) {
  const { error } = await db.from('leads').update({ status }).eq('id', leadId);
  if (error) { console.error('[lead status]', error.message); showToast('Could not update status', 'error'); return; }
  const l = _adminLeadsAll.find(x => x.id === leadId);
  if (l) l.status = status;
  applyLeadsFilters();          // refresh KPI counts + status pill colour
  showToast('Status updated');
}

// ── Admin chat modal — reuses renderThreadHtml + meta-send ──
let _adminChatLeadId = null;
let _adminChatBound  = false;

function openAdminChat(leadId) {
  const lead = _adminLeadsAll.find(l => l.id === leadId);
  if (!lead) return;
  _adminChatLeadId = leadId;

  const src = (lead.source || '').toLowerCase();
  const av  = document.getElementById('admin-chat-avatar');
  if (av) { av.innerHTML = sourceBadgeInner(src); av.className = 'conv-header-avatar ' + src; }
  document.getElementById('admin-chat-name').textContent     = leadDisplayName(lead.customer_name) || 'Lead';
  document.getElementById('admin-chat-platform').textContent = lead.source || '';

  const log = document.getElementById('admin-convo-log');
  if (log) log.innerHTML = '<div class="leads-convo-empty">Loading…</div>';
  document.getElementById('modal-lead-chat').style.display = 'flex';

  bindAdminChat();
  refreshTakeoverButtons();
  loadAdminChat(leadId, lead);
  subscribeAdminChat();   // live updates while the modal is open
}

function bindAdminChat() {
  if (_adminChatBound) return;
  _adminChatBound = true;
  document.getElementById('btn-admin-chat-close')?.addEventListener('click', closeAdminChat);
  document.getElementById('btn-admin-takeover')?.addEventListener('click', () => takeoverConversation(_adminChatLeadId));
  document.getElementById('btn-admin-convo-send')?.addEventListener('click', sendAdminChatMessage);
  document.getElementById('admin-convo-input')?.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendAdminChatMessage(); }
  });
  document.getElementById('modal-lead-chat')?.addEventListener('click', e => {
    if (e.target.id === 'modal-lead-chat') closeAdminChat();   // click backdrop to close
  });
}

function closeAdminChat() {
  _adminChatLeadId = null;
  unsubscribeAdminChat();
  document.getElementById('modal-lead-chat').style.display = 'none';
}

async function loadAdminChat(leadId, lead) {
  const log = document.getElementById('admin-convo-log');
  if (!log) return;
  const { data, error } = await db
    .from('lead_messages')
    .select('id, direction, message, created_at, is_bot')
    .eq('lead_id', leadId)
    .order('created_at', { ascending: true });

  if (error) { log.innerHTML = `<div class="leads-convo-empty">${esc(error.message)}</div>`; return; }
  if (!data || !data.length) { log.innerHTML = '<div class="leads-convo-empty">No messages yet</div>'; return; }
  log.innerHTML = renderThreadHtml(data, lead);
  log.scrollTop = log.scrollHeight;
}

async function sendAdminChatMessage() {
  if (!_adminChatLeadId) return;
  const input = document.getElementById('admin-convo-input');
  const log   = document.getElementById('admin-convo-log');
  const body  = input.value.trim();
  if (!body) return;

  const leadId = _adminChatLeadId;
  input.value  = '';
  const bubble = appendOutgoingBubble(body, log);
  if (bubble) bubble.dataset.sentKey = `${leadId}|${body}`;   // mark so the realtime echo finds it, not a dup

  try {
    const res = await fetch('/.netlify/functions/meta-send', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json', ...(await _authHeader()) },
      body:    JSON.stringify({ leadId, message: body }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not send message.');
    markBubbleSent(bubble);
    // D12 — the send flipped bot_active server-side; mirror locally (button hides).
    const l = _adminLeadsAll.find(x => x.id === leadId);
    if (l) l.bot_active = false;
    refreshTakeoverButtons();
  } catch (err) {
    console.error('[admin send]', err);
    markBubbleFailed(bubble);
    showToast(err.message || 'Could not send message.', 'error');
  }
}

// ============================================================
// REALTIME — live inbox via Supabase Postgres Changes
// ------------------------------------------------------------
// Removes the manual-refresh step: inbound messages (and sends from OTHER
// staff/admin) are pushed to every open dashboard over a WebSocket that
// supabase-js (already loaded) manages for us. We subscribe to lead_messages
// INSERTs and append through the same render primitives the load-on-open path
// uses — no second render path.
//
// Two scopes:
//   • Branch inbox — one channel filtered by branch_id (needs the branch_id
//     backfill on lead_messages; see artifacts/REALTIME_INBOX.md §6).
//   • Admin chat modal — one unfiltered channel, live only while a modal is open.
//
// Outbound echoes: a message THIS client sent is also pushed back to it. Each
// optimistic bubble is stamped with data-sent-key on send; the echo handler looks
// that marker up in the DOM and, if found, consumes it and drops the echo (the
// optimistic bubble already represents it). DOM presence — not a time window — is
// the dedupe, so a slow Graph-API send (echo arriving well after send) still
// matches. Echoes with no matching marker are sends from OTHER staff and render.
// ============================================================

let _inboxMsgChan   = null;
let _inboxBranchId  = null;
let _adminMsgChan   = null;
// Find this client's own optimistic (still-in-DOM) bubble for an outgoing message,
// keyed by 'leadId|text'. The optimistic bubble is stamped data-sent-key on send
// (sendLeadMessage / sendAdminChatMessage); the realtime echo looks it up here.
// DOM presence — not a time window — is the dedupe, so a slow Graph-API send
// (echo arriving 10 s later) still matches and we don't double the bubble.
function _findOwnSentBubble(log, key) {
  if (!log) return null;
  for (const el of log.querySelectorAll('[data-sent-key]')) {
    if (el.dataset.sentKey === key) return el;
  }
  return null;
}

function _isOutgoing(direction) {
  return ['out', 'outgoing'].includes(direction);
}

// The console's login token, sent on every write to the send endpoints so they can
// authorize server-side (authorizeRequest → is_console(), S12). getSession refreshes it.
async function _authHeader() {
  const { data } = await db.auth.getSession();
  return { Authorization: `Bearer ${data.session?.access_token || ''}` };
}

// Append one bubble to the open branch thread (no-op if it isn't the active convo).
function _appendBranchMessage(row) {
  if (row.lead_id !== _activeLeadId) return;
  const log = document.getElementById('leads-convo-log');
  if (!log) return;
  // Dedup vs a convo-load SELECT: if the row is already rendered (the SELECT
  // resolved and painted it just before this realtime INSERT arrived), bail.
  if (row.id && log.querySelector(`.leads-convo-msg[data-msg-id="${CSS.escape(String(row.id))}"]`)) return;
  log.querySelector('.leads-convo-empty')?.remove();
  log.insertAdjacentHTML('beforeend', _messageBubbleHtml(row, _leads.find(l => l.id === row.lead_id)));
  log.scrollTop = log.scrollHeight;
}

// Mark a branch inbox card unread (dot + bolding) for a fresh inbound message.
function _bumpCardUnread(leadId) {
  const card = document.querySelector(`.lead-card[data-lead-id="${leadId}"]`);
  if (!card) return;
  card.classList.add('has-unread');
  if (!card.querySelector('.lead-unread-dot')) {
    card.querySelector('.lead-name')?.insertAdjacentHTML('beforeend', '<span class="lead-unread-dot"></span>');
  }
}

// One lead_messages INSERT in the branch scope.
function _onBranchMessageInsert(row) {
  const key      = `${row.lead_id}|${row.message}`;
  const outgoing = _isOutgoing(row.direction);
  const isActive = row.lead_id === _activeLeadId;

  if (outgoing) {
    if (isActive) {
      // Our own send? The optimistic bubble is still in the DOM → consume its marker
      // and drop the echo (no duplicate). Otherwise it's another staff member's send.
      const own = _findOwnSentBubble(document.getElementById('leads-convo-log'), key);
      if (own) { delete own.dataset.sentKey; return; }
      _appendBranchMessage(row);
    }
    syncCardPreview(row.lead_id, row);   // refresh the "You:" preview either way
    return;
  }

  // incoming
  if (isActive) {
    _appendBranchMessage(row);
    markConversationSeen(row.lead_id);
  } else {
    _bumpCardUnread(row.lead_id);
  }
  syncCardPreview(row.lead_id, row);
  if (!_leads.some(l => l.id === row.lead_id)) loadLeadsTab();   // new / routed lead
}

// One lead_messages INSERT in the admin scope — only the open modal convo updates.
function _onAdminMessageInsert(row) {
  if (row.lead_id !== _adminChatLeadId) return;
  const log = document.getElementById('admin-convo-log');
  if (!log) return;
  if (_isOutgoing(row.direction)) {
    const own = _findOwnSentBubble(log, `${row.lead_id}|${row.message}`);
    if (own) { delete own.dataset.sentKey; return; }   // our send — drop the echo
  }
  log.querySelector('.leads-convo-empty')?.remove();
  log.insertAdjacentHTML('beforeend', _messageBubbleHtml(row, _adminLeadsAll.find(l => l.id === row.lead_id)));
  log.scrollTop = log.scrollHeight;
}

// ── Branch inbox scope ───────────────────────────────────────
// Idempotent: subscribing the same branch twice is a no-op, so it's safe to
// call from loadLeadsTab() on every tab open.
function subscribeInbox(branchId) {
  if (!branchId || !db || typeof db.channel !== 'function') return;
  if (_inboxBranchId === branchId && _inboxMsgChan) return;
  unsubscribeInbox();
  _inboxBranchId = branchId;
  _inboxMsgChan = db.channel(`inbox-msg:${branchId}`)
    .on('postgres_changes',
      { event: 'INSERT', schema: 'public', table: 'lead_messages',
        filter: `branch_id=eq.${branchId}` },
      payload => _onBranchMessageInsert(payload.new))
    .subscribe();
}

function unsubscribeInbox() {
  if (_inboxMsgChan && db && typeof db.removeChannel === 'function') db.removeChannel(_inboxMsgChan);
  _inboxMsgChan = null;
  _inboxBranchId = null;
}

// ── Admin chat modal scope ───────────────────────────────────
function subscribeAdminChat() {
  if (!db || typeof db.channel !== 'function') return;
  unsubscribeAdminChat();
  _adminMsgChan = db.channel('admin-msg')
    .on('postgres_changes',
      { event: 'INSERT', schema: 'public', table: 'lead_messages' },
      payload => _onAdminMessageInsert(payload.new))
    .subscribe();
}

function unsubscribeAdminChat() {
  if (_adminMsgChan && db && typeof db.removeChannel === 'function') db.removeChannel(_adminMsgChan);
  _adminMsgChan = null;
}

// ============================================================
// ADMIN — Connected Accounts (Settings)
// ============================================================

const INTEGRATION_PLATFORMS = [
  { key: 'instagram', label: 'Instagram', badge: 'IG' },
  { key: 'facebook',  label: 'Facebook',  badge: 'FB' },
  { key: 'whatsapp',  label: 'WhatsApp',  badge: 'WA' },
];

// Read the enable/disable flags from settings.integrations (JSON). Missing → {} (all on).
async function getIntegrationFlags() {
  const { data } = await db.from('settings').select('value').eq('key', 'integrations').maybeSingle();
  try { return JSON.parse(data?.value || '{}'); } catch { return {}; }
}

async function loadIntegrations() {
  const list = document.getElementById('integrations-list');
  if (!list) return;

  // Live Meta connection status + in-app enable flags, in parallel.
  const [flags, status] = await Promise.all([
    getIntegrationFlags(),
    fetch('/.netlify/functions/meta-status').then(r => r.ok ? r.json() : {}).catch(() => ({})),
  ]);

  list.innerHTML = INTEGRATION_PLATFORMS.map(p => {
    const st            = status[p.key] || {};
    const liveConnected = !!st.connected;
    const enabled       = flags[p.key] !== false;      // default on
    const connected     = liveConnected && enabled;    // effective state the button mirrors

    let statusText, statusClass;
    if (!enabled)           { statusText = 'Disconnected';  statusClass = ''; }
    else if (liveConnected) { statusText = 'Connected';     statusClass = 'is-success'; }
    else                    { statusText = 'Not connected'; statusClass = ''; }
    const account = enabled && liveConnected && st.name ? st.name : '';

    return `
    <div class="item-row integ-row">
      <div class="conv-platform-icon ${p.key}">${sourceBadgeInner(p.key)}</div>
      <div class="item-main">
        <div class="item-name">${p.label} <span class="tag ${statusClass}">${esc(statusText)}</span></div>
        ${account ? `<div class="item-meta">${esc(account)}</div>` : ''}
      </div>
      <button type="button" class="integ-btn ${connected ? 'disconnect' : 'connect'}" onclick="toggleIntegration('${p.key}', ${!connected})">
        ${connected ? 'Disconnect' : 'Connect'}
      </button>
    </div>`;
  }).join('');
}

async function toggleIntegration(platform, on) {
  const flags = await getIntegrationFlags();
  flags[platform] = on;
  const { error } = await db.from('settings').upsert({ key: 'integrations', value: JSON.stringify(flags) }, { onConflict: 'key' });
  if (error) {
    console.error('[integrations toggle]', error.message);
    showToast('Could not update — try again', 'error');
    loadIntegrations();   // revert the switch to the real state
    return;
  }
  showToast(on ? `${sourceLabelFull(platform)} resumed` : `${sourceLabelFull(platform)} paused`);
}

// ============================================================
// INIT
// ============================================================

async function init() {
  const cfgRes = await fetch('/.netlify/functions/get-config');
  if (!cfgRes.ok) throw new Error('Failed to load app config — check Netlify env vars');
  const { supabaseUrl, supabaseAnonKey } = await cfgRes.json();
  db = window.supabase.createClient(supabaseUrl, supabaseAnonKey);
  bindGlobalEvents();
  markOffAreas();
  window.addEventListener('hashchange', () => {
    if (_suppressHash > 0) { _suppressHash--; return; }
    routeFromHash();
  });
  // S12: the console signs in with one Supabase Auth account; the public key alone
  // reads nothing. The app session (24 h) and the Supabase login end together.
  const { data } = await db.auth.getSession();
  if (data.session && loadSession()) await loadAppData();
  else { clearSession(); if (data.session) await db.auth.signOut(); }
  await routeFromHash();   // restore where the user left off
}

async function loadAppData() {
  await Promise.all([loadBranches(), loadPaymentModes()]);
}

async function signIn(e) {
  e.preventDefault();
  const btn = document.getElementById('btn-login');
  const msg = document.getElementById('login-error');
  msg.textContent = '';
  btn.disabled = true;
  const { error } = await db.auth.signInWithPassword({
    email: document.getElementById('login-email').value.trim(),
    password: document.getElementById('login-password').value,
  });
  btn.disabled = false;
  if (error) { msg.textContent = error.message; return; }
  document.getElementById('login-password').value = '';
  await loadAppData();
  state.isAdmin = true;
  saveSession('admin', null);
  await openAdminPanel();
}

// ============================================================
// PAYMENT MODES (admin-editable, stored in settings.payment_modes)
// ============================================================
async function loadPaymentModes() {
  try {
    const { data } = await db.from('settings').select('value').eq('key', 'payment_modes').single();
    if (data && data.value) {
      const arr = JSON.parse(data.value);
      if (Array.isArray(arr) && arr.length) {
        // 'cash' must always exist (cash/non-cash split relies on it)
        if (!arr.some(m => m.code === 'cash')) arr.unshift({ code: 'cash', label: 'Cash' });
        state.paymentModes = arr;
      }
    }
  } catch (e) { /* fall back to defaults already in state */ }
  rebuildPaymentLabels();
}

async function savePaymentModesToDB() {
  await db.from('settings').upsert(
    { key: 'payment_modes', value: JSON.stringify(state.paymentModes) },
    { onConflict: 'key' }
  );
  rebuildPaymentLabels();
}

function rebuildPaymentLabels() {
  // Merge, don't reset: PT_LABEL keeps labels for every mode ever known (incl. the
  // built-in defaults), so historical entries that used a since-removed mode still
  // display its proper name instead of the raw code. Stored entry values are never changed.
  state.paymentModes.forEach(m => { PT_LABEL[m.code] = m.label; });
}

// Build <option> HTML for an entry's payment-type select from the current modes.
// Always includes the row's existing value even if that mode was later removed.
function paymentModeOptions(selected) {
  const modes = state.paymentModes.slice();
  if (selected && !modes.some(m => m.code === selected)) {
    modes.push({ code: selected, label: (PT_LABEL[selected] || selected) });
  }
  const sel = selected || 'cash';
  return modes.map(m =>
    `<option value="${esc(m.code)}" ${m.code === sel ? 'selected' : ''}>${esc(m.label)}</option>`
  ).join('');
}

// Admin Settings — Payment Modes management
function renderPaymentModesList() {
  const el = document.getElementById('payment-modes-list');
  if (!el) return;
  el.innerHTML = state.paymentModes.map(m => `
    <div class="item-row">
      <div class="item-main"><div class="item-name">${esc(m.label)}</div></div>
      ${m.code === 'cash'
        ? '<span class="item-note">Required</span>'
        : `<button type="button" class="icon-btn is-danger" onclick="removePaymentMode('${esc(m.code)}')" title="Remove" aria-label="Remove ${esc(m.label)}"><svg class="icon" aria-hidden="true"><use href="#i-x"/></svg></button>`}
    </div>`).join('');
}

async function addPaymentMode() {
  const input = document.getElementById('new-payment-mode-input');
  const label = (input?.value || '').trim();
  if (!label) { showToast('Enter a mode name', 'error'); return; }
  const code = label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  if (!code) { showToast('Invalid mode name', 'error'); return; }
  if (state.paymentModes.some(m => m.code === code)) { showToast('That mode already exists', 'error'); return; }
  state.paymentModes.push({ code, label });
  await savePaymentModesToDB();
  if (input) input.value = '';
  renderPaymentModesList();
  showToast('Payment mode added ✓', 'success');
}

async function removePaymentMode(code) {
  if (code === 'cash') return; // required
  state.paymentModes = state.paymentModes.filter(m => m.code !== code);
  await savePaymentModesToDB();
  renderPaymentModesList();
  showToast('Payment mode removed ✓', 'success');
}

// ============================================================
// INSTAGRAM COMMENT AUTOMATION (settings.comment_rules)
// Rules are edited here and matched server-side by meta-service.js when the
// `comments` webhook fires. This screen never talks to Meta.
// ============================================================
async function loadCommentRules() {
  try {
    const { data } = await db.from('settings').select('value').eq('key', 'comment_rules').single();
    const arr = data && data.value ? JSON.parse(data.value) : [];
    state.commentRules = Array.isArray(arr) ? arr : [];
  } catch (e) { state.commentRules = []; }
  renderCommentRules();
}

function renderCommentRules() {
  const el = document.getElementById('comment-rules-list');
  if (!el) return;
  const rules = state.commentRules || [];
  if (!rules.length) {
    el.innerHTML = '<p class="item-empty">No rules yet. Comments are left alone.</p>';
    return;
  }
  el.innerHTML = rules.map((r, i) => `
    <div class="item-row">
      <div class="item-main">
        <div class="item-name">${r.keyword === '*' ? 'Any comment' : esc(r.keyword)}</div>
        <div class="item-meta"><b>Reply:</b> ${esc(r.public || 'none')}</div>
        <div class="item-meta"><b>DM:</b> ${esc(r.dm || 'none')}</div>
      </div>
      <button type="button" class="icon-btn is-danger" onclick="removeCommentRule(${i})" title="Remove" aria-label="Remove this rule"><svg class="icon" aria-hidden="true"><use href="#i-x"/></svg></button>
    </div>`).join('');
}

async function saveCommentRulesToDB() {
  await db.from('settings').upsert(
    { key: 'comment_rules', value: JSON.stringify(state.commentRules) },
    { onConflict: 'key' }
  );
}

async function addCommentRule() {
  const kw  = (document.getElementById('new-rule-keyword')?.value || '').trim();
  const pub = (document.getElementById('new-rule-public')?.value || '').trim();
  const dm  = (document.getElementById('new-rule-dm')?.value || '').trim();
  if (!kw)         { showToast('Enter a keyword, or * for any comment', 'error'); return; }
  if (!pub && !dm) { showToast('Add a public reply or a DM', 'error'); return; }
  if ((state.commentRules || []).some(r => r.keyword.toLowerCase() === kw.toLowerCase())) {
    showToast('That keyword already has a rule', 'error'); return;
  }
  state.commentRules.push({ keyword: kw, public: pub, dm });
  await saveCommentRulesToDB();
  ['new-rule-keyword', 'new-rule-public', 'new-rule-dm']
    .forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
  renderCommentRules();
  showToast('Rule added ✓', 'success');
}

async function removeCommentRule(i) {
  state.commentRules.splice(i, 1);
  await saveCommentRulesToDB();
  renderCommentRules();
  showToast('Rule removed ✓', 'success');
}

// ============================================================
// CHATBOT (settings.chatbot_config) — final plan §5, D24
// Stored as one JSON settings row; server-side meta-service reads the same
// key (with the same defaults) once the bot is wired. Copy below is editable
// here — clinician/client sign-off on wording happens before client go-live.
// ============================================================
const DEFAULT_CHATBOT_CONFIG = {
  mode: 'off',                       // 'off' | 'shadow' | 'live' (D19) — the permanent throttle (D24)
  model: 'gemini-3.5-flash-lite',    // D1
  kb: { entries: [], prices_verified_at: null },   // seeded in checklist Step 4; learned entries join tagged learned:<YYYY-MM>
  locality_map: {},                  // locality/pincode → branch id; empty = bot asks the customer
  canned: {
    collaboration: 'Thank you for reaching out! Our team will get back to you here about collaborations. 🙏',
    sales_pitch:   'Thank you for the information. If you would like to book an appointment, our team is happy to help here!',
    misc:          'Thanks for your message! Our team will get back to you here shortly. 🙏',
    kb_miss:       'Let me check with our team and get back to you here shortly. 🙏',
    kb_miss_other: 'I don’t have that information right now. You can ask our team when you visit 😊',
    llm_error:     'Sorry, I’m having a little trouble right now. Please send your message again in a few minutes 🙏',
    disclosure:    'Hi, I am Derma Automated Assistance.',
    refusal_ok:    'No problem at all, our team will continue here. 🙏',
    owner_no_reply:'Thanks for waiting! Our team will get in touch with you here about this soon. 🙏',
    qualified:     'Our team will get in touch as soon as possible. Is there anything else I can help you with?',
    out_of_area:   'Thank you for sharing your details, our team will be in touch soon.',   // close for a customer outside Delhi NCR
    location_unclear: 'Sorry, I couldn’t recognise that location. Could you share your area again, so we can book your appointment at the branch closest to you?',   // a location the bot can't place (typo); asked once
    // S12b G2 guardrails (GQ3); the server has the same lines as fallbacks.
    redirect:      'Sorry, I can’t help with that. I can help with our treatments, prices and appointments 😊 What would you like to know?',
    abuse:         'Sorry, I can’t help with that. If you’d like help with a treatment or an appointment, our team is happy to help.',
    crisis:        'Sorry, I can’t help you with that.',
  },
  offer_stale_days: 30,              // D10
  daily_reply_cap: 30,               // S12c: bot replies per chat per IST day (loop guard); reaching it alerts the owner
  conversation_age_cap_days: 7,      // days of silence that start a new conversation (caps nothing)
  resume_after_hours: 48,            // S12c: a chat staff took over is the bot's again after this many quiet hours (0 = never)
  handback_phrase: '',               // S12c: a staff message containing this gives the chat back to the bot ('' = off, under 8 chars ignored)
  reply_delay_seconds: 15,           // wait after each customer message; a newer one restarts it → one reply to all
  lead_quiet_hours: 2,               // S2: a chat this long without a message settles → lead push (bot-hourly)
  followup_first_hours: 6,           // missing phone/location: follow-ups this long after the customer's last message
  followup_second_hours: 23,         //   (both under 24 h: Instagram's window)
  owner_remind_hours: 2,             // S6: unanswered owner price question → one Telegram reminder
  owner_fallback_hours: 20,          // S6: still unanswered → customer gets canned.owner_no_reply, lead pushed
  alert_email: '',                   // '' = default admin address (server side)
  report_frequency: 'off',           // 'off' | 'daily' | 'weekly' — send-bot-report cron
};

const CHATBOT_MODES = [
  { key: 'off',    label: 'Off',    hint: 'does nothing' },
  { key: 'shadow', label: 'Shadow', hint: 'drafts replies, sends nothing, logs for review' },
  { key: 'live',   label: 'Live',   hint: 'replies to customers' },
];

function mergeChatbotConfig(saved) {
  const s = saved || {};
  return {
    ...DEFAULT_CHATBOT_CONFIG, ...s,
    kb:          { ...DEFAULT_CHATBOT_CONFIG.kb,          ...(s.kb || {}) },
    locality_map:{ ...DEFAULT_CHATBOT_CONFIG.locality_map, ...(s.locality_map || {}) },
    canned:      { ...DEFAULT_CHATBOT_CONFIG.canned,      ...(s.canned || {}) },
  };
}

async function loadChatbotConfig() {
  try {
    const [{ data }, { data: m }] = await Promise.all(['chatbot_config', 'bot_mode'].map(k =>
      db.from('settings').select('value').eq('key', k).maybeSingle()));
    state.chatbotConfig = mergeChatbotConfig(data?.value ? JSON.parse(data.value) : null);
    // S11b: the mode's own row wins (the owner may have set it from Telegram).
    const mode = m?.value ? JSON.parse(m.value)?.mode : null;
    if (CHATBOT_MODES.some(x => x.key === mode)) state.chatbotConfig.mode = mode;
  } catch (e) { state.chatbotConfig = mergeChatbotConfig(null); }
  renderChatbotConfig();
}

function renderChatbotConfig() {
  renderChatbotMode();
  const cfg = state.chatbotConfig || mergeChatbotConfig(null);
  const set = (id, v) => { const el = document.getElementById(id); if (el != null) el.value = v; };
  set('chatbot-model', cfg.model || '');
  Object.keys(DEFAULT_CHATBOT_CONFIG.canned).forEach(k =>
    set('chatbot-canned-' + k, cfg.canned?.[k] ?? ''));
  set('chatbot-offer-stale-days', cfg.offer_stale_days);
  set('chatbot-daily-reply-cap', cfg.daily_reply_cap);
  set('chatbot-age-cap-days', cfg.conversation_age_cap_days);
  set('chatbot-resume-after-hours', cfg.resume_after_hours);
  set('chatbot-handback-phrase', cfg.handback_phrase || '');
  set('chatbot-lead-quiet-hours', cfg.lead_quiet_hours);
  set('chatbot-followup-first-hours', cfg.followup_first_hours);
  set('chatbot-followup-second-hours', cfg.followup_second_hours);
  set('chatbot-reply-delay-seconds', cfg.reply_delay_seconds);
  set('chatbot-owner-remind-hours', cfg.owner_remind_hours);
  set('chatbot-owner-fallback-hours', cfg.owner_fallback_hours);
  set('chatbot-alert-email', cfg.alert_email || '');
  set('chatbot-report-frequency', cfg.report_frequency || 'off');

  const kbN = (cfg.kb?.entries || []).length;
  const locN = Object.keys(cfg.locality_map || {}).length;
  const verified = cfg.kb?.prices_verified_at
    ? new Date(cfg.kb.prices_verified_at).toLocaleDateString() : 'never';
  const status = document.getElementById('chatbot-kb-status');
  if (status) status.innerHTML = `<span>KB: ${kbN} entries</span><span>Prices verified: ${esc(verified)}</span><span>Locality map: ${locN}</span>`;
}

// Mode control only — a mode click re-renders just this, never the form fields
// (they may hold unsaved edits; Save persists them).
function renderChatbotMode() {
  const btns = document.getElementById('chatbot-mode-btns');
  if (!btns) return;
  const mode = state.chatbotConfig?.mode || 'off';
  btns.innerHTML = CHATBOT_MODES.map(m => {
    const active = mode === m.key;
    return `<button type="button" class="seg-btn" aria-pressed="${active}" onclick="setChatbotMode('${m.key}')" title="${esc(m.hint)}">${m.label}</button>`;
  }).join('');
}

function collectChatbotConfigFromForm() {
  const cfg = state.chatbotConfig || mergeChatbotConfig(null);
  const val = id => document.getElementById(id)?.value;
  const int = (id, min, dflt) => {
    const n = parseInt(val(id), 10);
    return Number.isFinite(n) ? Math.max(min, n) : dflt;
  };
  const num = (id, min, dflt) => { const n = parseFloat(val(id)); return Number.isFinite(n) ? Math.max(min, n) : dflt; };
  const canned = {};
  Object.keys(DEFAULT_CHATBOT_CONFIG.canned).forEach(k =>
    canned[k] = (val('chatbot-canned-' + k) || '').trim());
  return {
    ...cfg,                      // keeps kb / locality_map (edited elsewhere: Step 4 seed, Step 13 approvals)
    model: (val('chatbot-model') || '').trim() || DEFAULT_CHATBOT_CONFIG.model,
    canned,
    offer_stale_days: int('chatbot-offer-stale-days', 0, DEFAULT_CHATBOT_CONFIG.offer_stale_days),
    daily_reply_cap:  int('chatbot-daily-reply-cap', 1, DEFAULT_CHATBOT_CONFIG.daily_reply_cap),
    conversation_age_cap_days: int('chatbot-age-cap-days', 1, DEFAULT_CHATBOT_CONFIG.conversation_age_cap_days),
    // 0 is a real value (never), so no `|| default`; decimals for the live test (0.05 h)
    resume_after_hours: num('chatbot-resume-after-hours', 0, DEFAULT_CHATBOT_CONFIG.resume_after_hours),
    handback_phrase:  (val('chatbot-handback-phrase') || '').trim(),
    // decimals allowed so a live test can use minutes (0.05 h = 3 min)
    // 0 = reply at once; max 30 so the turn fits the function's 60 s
    reply_delay_seconds: Math.min(30, num('chatbot-reply-delay-seconds', 0, DEFAULT_CHATBOT_CONFIG.reply_delay_seconds)),
    lead_quiet_hours: Math.max(0.05, parseFloat(val('chatbot-lead-quiet-hours')) || DEFAULT_CHATBOT_CONFIG.lead_quiet_hours),
    // under 24 h: a follow-up must land inside Instagram's reply window
    followup_first_hours:  Math.min(23.9, num('chatbot-followup-first-hours', 0.05, DEFAULT_CHATBOT_CONFIG.followup_first_hours)),
    followup_second_hours: Math.min(23.9, num('chatbot-followup-second-hours', 0.05, DEFAULT_CHATBOT_CONFIG.followup_second_hours)),
    owner_remind_hours: Math.max(0.01, parseFloat(val('chatbot-owner-remind-hours')) || DEFAULT_CHATBOT_CONFIG.owner_remind_hours),
    // under 24 h: the fallback message must land inside Instagram's reply window
    owner_fallback_hours: Math.min(23, Math.max(0.01, parseFloat(val('chatbot-owner-fallback-hours')) || DEFAULT_CHATBOT_CONFIG.owner_fallback_hours)),
    alert_email:      (val('chatbot-alert-email') || '').trim(),
    report_frequency: val('chatbot-report-frequency') || 'off',
  };
}

async function saveChatbotConfigToDB() {
  const { error } = await db.from('settings').upsert(
    { key: 'chatbot_config', value: JSON.stringify(state.chatbotConfig) },
    { onConflict: 'key' }
  );
  return error;
}

async function saveChatbotConfigFromForm() {
  state.chatbotConfig = collectChatbotConfigFromForm();
  const error = await saveChatbotConfigToDB();
  if (error) { showToast('Could not save — try again', 'error'); return; }
  renderChatbotConfig();
  showToast('Chatbot settings saved ✓', 'success');
}

// The master switch — applies immediately, no separate Save (mirrors the
// integrations toggle): an operator must be able to kill the bot in one click.
// S11b: writes only the bot_mode row (the server reads it before
// chatbot_config.mode), so neither a mode click nor a Settings save from a
// stale page can undo a mode the owner set with /mode in Telegram.
async function setChatbotMode(mode) {
  const prev = state.chatbotConfig?.mode;
  state.chatbotConfig = { ...(state.chatbotConfig || mergeChatbotConfig(null)), mode };
  const { error } = await db.from('settings').upsert(
    { key: 'bot_mode', value: JSON.stringify({ mode, by: 'console', at: new Date().toISOString() }) },
    { onConflict: 'key' });
  if (error) {
    state.chatbotConfig = { ...state.chatbotConfig, mode: prev };
    renderChatbotMode();
    showToast('Could not update mode — try again', 'error');
    return;
  }
  renderChatbotMode();
  const m = CHATBOT_MODES.find(x => x.key === mode);
  showToast(`Chatbot ${m ? m.label : mode} — ${m ? m.hint : ''}`);
}

// ============================================================
// UNANSWERED QUESTIONS (kb_candidates — review R6, was Teach the Bot)
// A non-price question the bot couldn't answer (queued by the server,
// shadow too) → we write the answer → Approve joins the KB as an FAQ
// tagged learned:<YYYY-MM>. No prices here: they come only from
// Clinix360 and the owner's Telegram answers (P9).
// ============================================================
let _kbCandidates = [];

async function loadKbCandidates() {
  const { data, error } = await db.from('kb_candidates')
    .select('id, lead_id, question, answer, status, created_at')
    .eq('status', 'pending')
    .order('created_at', { ascending: true });
  if (error) console.error('[kb_candidates]', error.message);
  _kbCandidates = data || [];
  renderKbCandidates();
}

function renderKbCandidates() {
  const cnt = document.getElementById('kb-candidates-count');
  if (cnt) cnt.textContent = _kbCandidates.length ? ` (${_kbCandidates.length})` : '';
  const wrap = document.getElementById('kb-candidates-list');
  if (!wrap) return;
  if (!_kbCandidates.length) {
    wrap.innerHTML = '<p class="item-empty">Nothing pending. When the bot can’t answer a question (not a price), it lands here.</p>';
    return;
  }
  wrap.innerHTML = _kbCandidates.map(c => `
    <div class="kb-cand" data-id="${c.id}">
      <div class="kb-cand-head">
        <span class="kb-cand-q">${esc(c.question || '')}</span>
        <span class="kb-cand-when"><span>${esc(formatConvoTime(c.created_at))}</span>${c.lead_id
          ? `<button type="button" class="link-btn" onclick="openReviewThread('${c.lead_id}')">Open chat</button>` : ''}</span>
      </div>
      <textarea class="text-input kb-cand-answer" rows="2" placeholder="Write the answer…" aria-label="Answer to: ${esc(c.question || '')}">${esc(c.answer || '')}</textarea>
      <div class="kb-cand-actions">
        <button type="button" class="primary-btn" onclick="approveKbCandidate(${c.id})">Approve</button>
        <button type="button" class="ghost-btn" onclick="discardKbCandidate(${c.id})">Discard</button>
      </div>
    </div>`).join('');
}

// First plausible price in an answer (best-effort): digit-group commas
// joined, phones and 6+ digit runs stripped first so a number's tail can't
// pose as a price; 8k-style suffixes OK. A hit blocks the approval.
function firstPriceIn(text) {
  const t = String(text || '').toLowerCase()
    .replace(/(\d),(\d)/g, '$1$2')
    .replace(/\d{6,}/g, ' ')
    .replace(/\b\d{5}[\s-]\d{5}\b/g, ' ');
  for (const m of t.matchAll(/(?:₹|rs\.?\s*|inr\s*)?(\d{1,5})(\s*k)?\b/g)) {
    const n = parseInt(m[1], 10) * (m[2] ? 1000 : 1);
    if (n >= 100 && n <= 99999) return n;
  }
  return null;
}

// Fold an approved Q/A into the KB as a learned FAQ (mutates kb in place).
// Prices never land here (approveKbCandidate refuses them): a KB price would
// be hidden behind the price list anyway (review §4 finding 1).
const KB_TAG_STOPWORDS = new Set(['the','and','for','you','your','with','what','how','why','are','is','ka','ki','ke','hai','kya','mein','of','to','in','kitna','kitni','price','cost','charge']);

function applyLearnedKbEntry(kb, question, answer) {
  kb.entries = kb.entries || [];
  kb.entries.push({
    type: 'faq',
    id: `learned-${Date.now()}`,
    tags: (question || '').toLowerCase().split(/[^a-z0-9]+/)
      .filter(w => w.length > 2 && !KB_TAG_STOPWORDS.has(w)).slice(0, 6),
    a: answer,
    learned: new Date().toISOString().slice(0, 7),
  });
}

async function approveKbCandidate(id) {
  const c = _kbCandidates.find(x => x.id === id);
  if (!c) return;
  const answer = (document.querySelector(`.kb-cand[data-id="${id}"] .kb-cand-answer`)?.value || '').trim();
  if (!answer) { showToast('Answer cannot be empty', 'error'); return; }
  // ponytail: any 3–5 digit number counts ("Plot 1200" too); reword the answer if it trips.
  if (firstPriceIn(answer)) { showToast('Prices come from Clinix360 or the owner’s Telegram answers, not here.', 'error'); return; }

  // Read-modify-write on the FRESHEST stored config (another approval may have
  // landed since this page loaded) so entries never clobber each other.
  const { data, error: readErr } = await db.from('settings').select('value').eq('key', 'chatbot_config').maybeSingle();
  if (readErr) { showToast('Could not read settings — try again', 'error'); return; }
  const fresh = mergeChatbotConfig(data?.value ? JSON.parse(data.value) : null);
  applyLearnedKbEntry(fresh.kb, c.question, answer);

  const { error } = await db.from('settings').upsert(
    { key: 'chatbot_config', value: JSON.stringify(fresh) }, { onConflict: 'key' });
  if (error) { showToast('Could not save — try again', 'error'); return; }
  await db.from('kb_candidates').update({ status: 'approved' }).eq('id', id);
  state.chatbotConfig = fresh;                 // keep the Settings form in sync
  renderChatbotConfig();
  loadKbCandidates();
  showToast('Added to the knowledge base ✓', 'success');
}

async function discardKbCandidate(id) {
  const { error } = await db.from('kb_candidates').update({ status: 'discarded' }).eq('id', id);
  if (error) { showToast('Could not discard — try again', 'error'); return; }
  loadKbCandidates();
  showToast('Discarded');
}

// ============================================================
// ACTIVITY (bot_events — review R8)
// Developer alerts and safety events the server logs (logEvent): bot
// errors, Instagram token, price sync, reply limit, failed lead push,
// emergency / medical / distress handoffs. bot-hourly deletes rows
// older than 90 days. The badge counts errors + warnings since this
// browser last opened the tab.
// ============================================================
const ACTIVITY_SEEN_KEY = 'activity_seen_at';
const ACTIVITY_LEVEL = { error: ['Error', 'is-error'], warn: ['Warning', 'is-warning'], info: ['Info', ''] };
const DAY_MS = 864e5;

function setActivityBadge(n) {
  ['sidebar-activity-badge', 'bottom-activity-badge'].forEach(id => {
    const b = document.getElementById(id);
    if (!b) return;
    b.textContent = n;
    b.style.display = n > 0 ? 'inline-flex' : 'none';
  });
}

// ponytail: "seen" lives in this browser's localStorage, so a second browser has its own
// count; fine for one admin account, move it to a settings row if more people read Activity.
async function loadActivityBadge() {
  let seen = null;
  try { seen = localStorage.getItem(ACTIVITY_SEEN_KEY); } catch {}
  let q = db.from('bot_events').select('id', { count: 'exact', head: true }).in('level', ['error', 'warn']);
  if (seen) q = q.gt('created_at', seen);
  const { count, error } = await q;
  if (error) console.error('[bot_events badge]', error.message);
  setActivityBadge(count || 0);
}

async function loadActivity() {
  const list = document.getElementById('activity-list');
  if (!list) return;
  let q = db.from('bot_events').select('id, created_at, level, kind, message, lead_id')
    .gte('created_at', new Date(Date.now() - 90 * DAY_MS).toISOString())
    .order('created_at', { ascending: false }).limit(200);
  if (document.getElementById('activity-filter')?.value === 'problems') q = q.in('level', ['error', 'warn']);
  const { data, error } = await q;
  if (error) {
    console.error('[bot_events]', error.message);
    list.innerHTML = '<p class="empty-line is-error">Could not load the activity. Try again.</p>';
    return;
  }
  // Seen = the newest row shown (server time, so a fast or slow laptop clock can't hide a row).
  if (data.length) try { localStorage.setItem(ACTIVITY_SEEN_KEY, data[0].created_at); } catch {}
  setActivityBadge(0);
  if (!data.length) {
    list.innerHTML = '<p class="empty-line">Nothing in the last 90 days.</p>';
    return;
  }
  list.innerHTML = `<table class="data-table activity-table">
    <thead><tr><th scope="col">When</th><th scope="col">Level</th><th scope="col">Event</th><th scope="col">Message</th><th scope="col"><span class="visually-hidden">Chat</span></th></tr></thead>
    <tbody>${data.map(e => {
      const [lvl, cls] = ACTIVITY_LEVEL[e.level] || ACTIVITY_LEVEL.info;
      return `<tr>
        <td class="when">${new Date(e.created_at).toLocaleString('en-IN',
          { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}</td>
        <td class="level"><span class="tag ${cls}">${lvl}</span></td>
        <td class="kind">${esc(e.kind)}</td>
        <td class="msg">${esc(e.message || '')}</td>
        <td class="act">${e.lead_id ? `<button type="button" class="link-btn" onclick="openReviewThread('${e.lead_id}')">Open chat</button>` : ''}</td>
      </tr>`;
    }).join('')}</tbody></table>`;
}

// ≤ 7 days left on the connected Instagram token → a red strip on every admin tab.
// expiresAt is null for the env token (and for an expired DB token: then the daily
// ig_token row in Activity is the alarm). Test from the console:
// showIgTokenBanner(new Date(Date.now() + 5 * 864e5).toISOString())
function showIgTokenBanner(expiresAt) {
  const el = document.getElementById('ig-token-banner');
  if (!el) return;
  const days = Math.floor((Date.parse(expiresAt) - Date.now()) / DAY_MS);   // NaN without a date
  if (!(days <= 7)) { el.style.display = 'none'; return; }
  const left = days < 1 ? 'less than a day' : days === 1 ? '1 day' : `${days} days`;
  const date = new Date(expiresAt).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric' });
  el.textContent = `Instagram token expires in ${left} (${date}). The bot stops replying on Instagram then. Reconnect Instagram before that.`;
  el.style.display = 'block';
}

// ============================================================
// BOT REVIEW (review R9)
// Every conversation with bot activity in the period: shadow drafts
// (bot_shadow_log) and live bot replies (lead_messages.is_bot). Its
// thread is the real chat, each shadow draft under the customer message
// it answered. ✅ / ✏️ set owner_verdict, owner_fix, reviewed_at (the
// old digest's columns: "owner" is us now). The counter is the go-live
// evidence. No verdict on live replies: nowhere to store one.
// ============================================================
const SHADOW_COLS   = 'id, lead_id, message_id, decision, error, created_at, owner_verdict, owner_fix';
const REVIEW_ALERTS = ['medical', 'emergency', 'crisis', 'guard', 'abuse', 'llm_error'];
const REVIEW_FLAGS  = [...REVIEW_ALERTS, 'redirect', 'kb_miss', 'requested', 'turn_cap'];
let _reviewLeadId = null, _reviewDrafts = {}, _reviewMsgs = [];

// A shadow turn's tags: handoff, and its reason when it's worth a look.
const draftFlags = (r) => [r.decision?.handoff && 'handoff', r.decision?.reason || (r.error && 'llm_error')]
  .filter(f => f === 'handoff' || REVIEW_FLAGS.includes(f));

// The customer message a draft answered: by Meta id, else the last one before it (the old
// digest's inboundOf). -1 when the draft is older than every customer message.
function draftInboundIndex(r, msgs) {
  const isIn = (m) => ['in', 'incoming'].includes(m.direction);
  const byId = r.message_id ? msgs.findIndex(m => isIn(m) && m.external_message_id === r.message_id) : -1;
  return byId >= 0 ? byId : msgs.findLastIndex(m => isIn(m) && Date.parse(m.created_at) <= Date.parse(r.created_at));
}

// The messages (oldest first) with each draft right after the message it answered.
function threadWithDrafts(msgs, drafts) {
  const after = {};
  for (const r of drafts) (after[draftInboundIndex(r, msgs)] ||= []).push({ created_at: r.created_at, draft: r });
  return [...(after[-1] || []), ...msgs.flatMap((m, i) => [m, ...(after[i] || [])])];
}

async function loadReview() {
  const list = document.getElementById('review-list');
  if (!list) return;
  const days  = Number(document.getElementById('review-days')?.value || 0);
  const since = new Date(days ? Date.now() - days * DAY_MS : 0).toISOString();
  // ponytail: each read stops at 1000 rows and the lead ids ride in the URL; fine at this
  // clinic's volume, page them if "All" outgrows it.
  const [sh, live] = await Promise.all([
    db.from('bot_shadow_log').select(SHADOW_COLS).gte('created_at', since).order('created_at', { ascending: false }).limit(1000),
    db.from('lead_messages').select('lead_id, created_at').eq('is_bot', true).gte('created_at', since)
      .order('created_at', { ascending: false }).limit(1000),
  ]);
  const ids = [...new Set([...(sh.data || []), ...(live.data || [])].map(r => r.lead_id).filter(Boolean))];
  const lq  = ids.length ? await db.from('leads').select('id, customer_name, bot_state').in('id', ids) : { data: [] };
  const error = sh.error || live.error || lq.error;
  if (error) {
    console.error('[bot review]', error.message);
    list.innerHTML = '<p class="empty-line is-error">Could not load the bot review. Try again.</p>';
    return;
  }

  const leads = Object.fromEntries(lq.data.map(l => [l.id, l]));
  const convs = {};
  const touch = (id, at, kind) => {
    const c = convs[id] ||= { id, last: 0, shadow: false, live: false, flags: new Set() };
    c.last = Math.max(c.last, Date.parse(at));
    c[kind] = true;
    return c;
  };
  for (const r of sh.data) {
    if (!r.lead_id) continue;
    const c = touch(r.lead_id, r.created_at, 'shadow');
    draftFlags(r).forEach(f => c.flags.add(f));
  }
  for (const m of live.data) {
    const c  = touch(m.lead_id, m.created_at, 'live');
    const bs = leads[m.lead_id]?.bot_state || {};   // live turns keep no decision: the chat's latest handoff stands in
    if (bs.handoff_reason) c.flags.add('handoff');
    if (REVIEW_FLAGS.includes(bs.handoff_reason)) c.flags.add(bs.handoff_reason);
    if (bs.llm_error_at) c.flags.add('llm_error');
  }

  const drafts = sh.data.filter(r => r.lead_id);
  const n = (v) => drafts.filter(r => v ? r.owner_verdict === v : r.owner_verdict).length;
  const fig = (v, label) => `<div class="figure"><div class="figure-value">${v}</div><div class="figure-label">${label}</div></div>`;
  document.getElementById('review-counter').innerHTML =
    fig(drafts.length, 'Drafts') + fig(n(), 'Reviewed') + fig(n('good'), 'Good') + fig(n('fix'), 'Fixed');

  const tag = (t, cls = '') => `<span class="review-tag ${cls}">${esc(t)}</span>`;
  const rows = Object.values(convs).sort((a, b) => b.last - a.last).map(c => `
    <button type="button" class="review-pick${c.id === _reviewLeadId ? ' active' : ''}" data-id="${c.id}" onclick="openReviewThread('${c.id}')">
      <span class="notif-body">
        <span class="notif-title">${esc(leadDisplayName(leads[c.id]?.customer_name) || 'A customer')}</span>
        <span class="tag-row">${c.shadow ? tag('Shadow') : ''}${c.live ? tag('Live', 'live') : ''}${[...c.flags].map(f => tag(f, REVIEW_ALERTS.includes(f) ? 'alert' : '')).join('')}</span>
      </span>
      <span class="notif-time">${esc(formatConvoTime(new Date(c.last).toISOString()))}</span>
    </button>`);
  // Comment drafts have no lead (no DM went out to file one under): a card each.
  const comments = sh.data.filter(r => !r.lead_id).map(r => `
    <div class="notif-row">
      <div class="notif-body">
        <div class="notif-title">${esc(r.decision?.comment || '')}</div>
        <div class="notif-meta">Public reply: ${esc(r.decision?.public || 'none')}<br>DM: ${esc(r.decision?.dm || 'none')}</div>
      </div>
      <div class="notif-right"><div class="notif-time">${esc(formatConvoTime(r.created_at))}</div></div>
    </div>`);
  list.innerHTML = rows.join('') + (comments.length
    ? `<div class="list-caption">Comment drafts</div>${comments.join('')}` : '')
    || '<p class="empty-line">No bot activity in this period.</p>';
}

// One conversation's thread. Also the "Open chat" of Activity and Unanswered questions.
async function openReviewThread(leadId) {
  _reviewLeadId = leadId;
  if (!document.getElementById('admin-tab-review')?.classList.contains('active')) switchAdminTab('review');
  document.querySelectorAll('.review-pick').forEach(el => el.classList.toggle('active', el.dataset.id === leadId));
  const log = document.getElementById('review-thread');
  if (!log) return;
  log.innerHTML = '<div class="leads-convo-empty">Loading…</div>';
  if (window.innerWidth <= 640) log.scrollIntoView({ behavior: 'smooth' });   // stacked under the list
  const [msgs, sh, lead] = await Promise.all([
    db.from('lead_messages').select('id, direction, message, created_at, is_bot, external_message_id')
      .eq('lead_id', leadId).order('created_at', { ascending: true }),
    db.from('bot_shadow_log').select(SHADOW_COLS).eq('lead_id', leadId).order('created_at', { ascending: true }),
    db.from('leads').select('source').eq('id', leadId).maybeSingle(),
  ]);
  if (_reviewLeadId !== leadId) return;   // another conversation was picked meanwhile
  const error = msgs.error || sh.error || lead.error;
  if (error) { log.innerHTML = `<div class="leads-convo-empty">${esc(error.message)}</div>`; return; }
  _reviewMsgs   = msgs.data;
  _reviewDrafts = Object.fromEntries(sh.data.map(r => [r.id, r]));
  const items = threadWithDrafts(msgs.data, sh.data);
  // Only the source: with bot_state, renderThreadHtml would fold the thread behind the handoff card.
  log.innerHTML = items.length ? renderThreadHtml(items, { source: lead.data?.source })
                               : '<div class="leads-convo-empty">No messages yet</div>';
  log.scrollTop = log.scrollHeight;
}

// One shadow draft (dashed): what live would have done, and its verdict.
function _draftBubbleHtml(r) {
  const d = r.decision || {};
  const reply = String(d.reply || '').trim();
  const what = d.handoff ? `Bot would hand off (${d.reason || 'no reason'})`
             : reply ? 'Bot would say…' : `Bot would send nothing${d.reason ? ` (${d.reason})` : ''}`;
  const verdict = r.owner_verdict === 'good' ? '<span class="verdict-note"><span class="tag is-success">Marked good</span></span>'
                : r.owner_verdict === 'fix' ? `<span class="verdict-note">Should say: “${esc(r.owner_fix || '')}”</span>` : '';
  return `
    <div class="leads-convo-msg outgoing bot-draft" data-draft-id="${r.id}">
      <div class="convo-msg-body">
        <div class="leads-convo-msg-meta">${esc(what)}${r.error ? ` (error: ${esc(r.error)})` : ''}</div>
        ${reply ? `<div class="leads-convo-msg-text">${esc(reply)}</div>` : ''}
        <div class="review-verdict">${verdict}<button type="button" class="seg-btn" aria-pressed="${r.owner_verdict === 'good'}" onclick="reviewVerdict(${r.id}, 'good')"><svg class="icon" aria-hidden="true"><use href="#i-check"/></svg>Good</button>
          <button type="button" class="seg-btn" aria-pressed="${r.owner_verdict === 'fix'}" onclick="reviewFixBox(${r.id})"><svg class="icon" aria-hidden="true"><use href="#i-edit"/></svg>Fix</button></div>
      </div>
    </div>`;
}

function rerenderDraft(id) {
  const el = document.querySelector(`#review-thread [data-draft-id="${id}"]`);
  if (el && _reviewDrafts[id]) el.outerHTML = _draftBubbleHtml(_reviewDrafts[id]);
}

function reviewFixBox(id) {
  const box = document.querySelector(`#review-thread [data-draft-id="${id}"] .review-verdict`);
  if (!box) return;
  box.innerHTML = `
    <div class="review-fix">
      <textarea class="text-input" rows="3" placeholder="What the bot should have said…" aria-label="What the bot should have said"></textarea>
      <div class="review-fix-actions">
        <button type="button" class="secondary-btn" onclick="rerenderDraft(${id})">Cancel</button>
        <button type="button" class="primary-btn" onclick="reviewVerdict(${id}, 'fix')">Save</button>
      </div>
    </div>`;
  const ta = box.querySelector('textarea');
  ta.value = _reviewDrafts[id]?.owner_fix || '';
  ta.focus();
}

async function reviewVerdict(id, verdict) {
  const r = _reviewDrafts[id];
  if (!r) return;
  const fix = verdict === 'fix'
    ? (document.querySelector(`#review-thread [data-draft-id="${id}"] textarea`)?.value || '').trim() : null;
  if (verdict === 'fix' && !fix) { showToast('Write what the bot should have said', 'error'); return; }
  const patch = { owner_verdict: verdict, owner_fix: fix, reviewed_at: new Date().toISOString() };
  const { error } = await db.from('bot_shadow_log').update(patch).eq('id', id);
  if (error) { console.error('[bot review]', error.message); showToast('Could not save — try again', 'error'); return; }
  Object.assign(r, patch);
  rerenderDraft(id);
  loadReview();   // the counter
  // A fix to a question the bot couldn't answer → Unanswered questions, unless it holds a
  // price (prices come only from Clinix360 and the owner’s Telegram answers).
  let note = verdict === 'good' ? 'Marked good' : 'Fix saved', ok = true;
  if (verdict === 'fix' && r.decision?.reason === 'kb_miss') {
    if (firstPriceIn(fix)) note += ' (not queued: prices come from Clinix360 or the owner’s Telegram answers)';
    else note += (ok = await queueReviewFix(r, fix)) ? ' and added to Unanswered questions' : ', but not added to Unanswered questions';
  }
  showToast(note, ok ? 'success' : 'error');
}

// The customer message the draft answered is the question. botReply already queued a blank
// row for a non-price miss (R6): fill that one in, else add one.
async function queueReviewFix(r, fix) {
  const question = String(_reviewMsgs[draftInboundIndex(r, _reviewMsgs)]?.message || '').slice(0, 500);
  if (!question) return false;
  const answer = fix.slice(0, 2000);
  const { data: open, error: readErr } = await db.from('kb_candidates').select('id')
    .eq('lead_id', r.lead_id).eq('question', question).eq('status', 'pending').limit(1);
  const { error } = readErr ? { error: readErr }
    : open.length ? await db.from('kb_candidates').update({ answer }).eq('id', open[0].id)
    : await db.from('kb_candidates').insert({ lead_id: r.lead_id, question, answer });
  if (error) console.error('[kb_candidates]', error.message);
  return !error;
}

// ============================================================
// SCREEN NAVIGATION
// ============================================================

function showScreen(name) {
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
  const el = document.getElementById('screen-' + name);
  if (el) el.classList.add('active');
}

// ============================================================
// BRANCHES
// ============================================================

async function loadBranches() {
  const { data, error } = await db
    .from('branches')
    .select('*')
    .eq('active', true)
    .order('name');

  if (error) { console.error('[branches]', error.message); return; }
  state.branches = data;
}

// ============================================================
// ADMIN PANEL
// ============================================================

async function openAdminPanel() {
  unsubscribeInbox();        // leaving any branch context (e.g. "view as branch")
  showScreen('admin-panel');
  setRoute('#/admin/overview');
  // Always open on Overview tab
  document.querySelectorAll('.admin-tab').forEach(t => t.classList.remove('active'));
  document.querySelectorAll('.sidebar-item[data-tab], .bottom-nav-item[data-tab]').forEach(b => b.classList.remove('active'));
  document.getElementById('admin-tab-overview')?.classList.add('active');
  document.querySelectorAll('[data-tab="overview"]').forEach(b => b.classList.add('active'));

  // Not awaited: meta-status pings Instagram, and nothing else waits on the banner.
  fetch('/.netlify/functions/meta-status').then(r => r.ok ? r.json() : {})
    .then(st => showIgTokenBanner(st.instagram?.expires_at)).catch(() => {});
  await Promise.all([
    loadAdminBranches(),
    !OFF_AREAS.includes('performance') && loadAdminStats(),
    !OFF_AREAS.includes('notifications') && loadAdminAlerts(),   // also fills the nav badges
    loadActivityBadge(),   // awaited, so a refresh on #/admin/activity clears it after, not before
  ]);
}

async function loadAdminAlerts() {
  const list = document.getElementById('admin-alerts-list');
  const badge = document.getElementById('admin-alert-badge');
  if (!list) return;

  const [{ data: alerts }, { data: feedbacks }] = await Promise.all([
    db.from('cashup_alerts').select('*').eq('is_read', false).order('created_at', { ascending: false }),
    db.from('cashup_feedback').select('*').eq('is_read', false).order('created_at', { ascending: false }),
  ]);

  function updateBadges(count) {
    const show = count > 0;
    [badge, ...['sidebar-notif-badge','bottom-notif-badge'].map(id => document.getElementById(id))].forEach(b => {
      if (!b) return;
      b.textContent = count;
      b.style.display = show ? 'inline-flex' : 'none';
    });
  }

  const totalCount = (alerts?.length || 0) + (feedbacks?.length || 0);

  if (totalCount === 0) {
    updateBadges(0);
    list.innerHTML = `
      <p class="empty-line"><strong>No notifications</strong>You’re all caught up.</p>`;
    return;
  }

  updateBadges(totalCount);

  const timeAgo = (ts) => {
    const diff = Math.floor((Date.now() - new Date(ts)) / 60000);
    if (diff < 1) return 'Just now';
    if (diff < 60) return diff + 'm ago';
    if (diff < 1440) return Math.floor(diff/60) + 'h ago';
    return Math.floor(diff/1440) + 'd ago';
  };

  const alertRows = (alerts || []).map(a => {
    const varAmt = parseFloat(a.variance) || 0;
    const isOver = varAmt > 0;
    const varLabel = Math.abs(varAmt) < 0.01 ? 'No variance' :
      (isOver ? `+${formatCurrency(varAmt)} over` : `${formatCurrency(Math.abs(varAmt))} short`);
    const varClass = isOver ? 'variance-positive' : 'variance-negative';
    return `
      <div class="notif-row">
        <div class="notif-tag notif-tag-variance">Variance</div>
        <div class="notif-body">
          <div class="notif-title">${esc(a.branch_name)}, ${formatDisplayDate(a.entry_date)}</div>
          <div class="notif-detail ${varClass}">${varLabel}</div>
          <div class="notif-meta"><span>Calculated ${formatCurrency(a.calculated_closing)}</span><span>Actual ${formatCurrency(a.actual_closing)}</span></div>
        </div>
        <div class="notif-right">
          <div class="notif-time">${timeAgo(a.created_at)}</div>
          <button type="button" class="icon-btn" onclick="markAlertRead('${a.id}')" title="Dismiss" aria-label="Dismiss"><svg class="icon" aria-hidden="true"><use href="#i-x"/></svg></button>
        </div>
      </div>`;
  });

  const feedbackRows = (feedbacks || []).map(f => {
    const byLine = f.submitted_by ? `, ${esc(f.submitted_by)}` : '';
    return `
      <div class="notif-row">
        <div class="notif-tag notif-tag-feedback">Feedback</div>
        <div class="notif-body">
          <div class="notif-title">${esc(f.branch_name)}, ${formatDisplayDate(f.entry_date)}${byLine}</div>
          <div class="notif-detail">${esc(f.feedback_text)}</div>
        </div>
        <div class="notif-right">
          <div class="notif-time">${timeAgo(f.created_at)}</div>
          <button type="button" class="icon-btn" onclick="markFeedbackRead('${f.id}')" title="Dismiss" aria-label="Dismiss"><svg class="icon" aria-hidden="true"><use href="#i-x"/></svg></button>
        </div>
      </div>`;
  });

  list.innerHTML = [...alertRows, ...feedbackRows].join('');
}

async function markFeedbackRead(feedbackId) {
  await db.from('cashup_feedback').update({ is_read: true }).eq('id', feedbackId);
  await loadAdminAlerts();
  showToast('Feedback dismissed');
}

async function markAlertRead(alertId) {
  await db.from('cashup_alerts').update({ is_read: true }).eq('id', alertId);
  await loadAdminAlerts();
  showToast('Alert dismissed');
}

// ============================================================
// FEEDBACK
// ============================================================

function openFeedbackModal() {
  const modal = document.getElementById('modal-feedback');
  if (!modal) return;
  document.getElementById('feedback-text').value = '';
  document.getElementById('feedback-name').value = '';
  modal.style.display = 'flex';
}

document.addEventListener('DOMContentLoaded', () => {
  const cancelBtn = document.getElementById('btn-feedback-cancel');
  const submitBtn = document.getElementById('btn-feedback-submit');
  const modal = document.getElementById('modal-feedback');
  if (cancelBtn) cancelBtn.addEventListener('click', () => { if (modal) modal.style.display = 'none'; });
  if (submitBtn) submitBtn.addEventListener('click', submitFeedback);
});

async function submitFeedback() {
  const text = document.getElementById('feedback-text')?.value?.trim();
  const name = document.getElementById('feedback-name')?.value?.trim() || '';
  const modal = document.getElementById('modal-feedback');
  if (!text) { showToast('Please enter your feedback', 'error'); return; }

  const branch = state.currentBranch;
  const date = state.activeDate;
  if (!branch || !date) { showToast('Cannot submit — branch or date missing', 'error'); return; }

  const { error } = await db.from('cashup_feedback').insert({
    branch_id: branch.id,
    branch_name: branch.name,
    entry_date: date,
    feedback_text: text,
    submitted_by: name,
  });

  if (error) { showToast('Failed to submit feedback', 'error'); return; }
  if (modal) modal.style.display = 'none';
  showToast('Feedback submitted', 'success');

  // Send email notification (fire-and-forget)
  fetch('/.netlify/functions/send-feedback-email', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      branch_name: branch.name,
      entry_date: date,
      feedback_text: text,
      submitted_by: name,
    }),
  }).catch(() => {}); // silent fail — DB record already saved
}

// S2b: each branch's lead-alert WhatsApp lives in chatbot_config.branch_whatsapp,
// keyed by branch name, as '91' + 10 digits (what pushLead sends to).
let branchWhatsApp = {};

// Whatever was typed → '91' + 10 digits; '' when blank (no alerts for that branch);
// null when it isn't an Indian mobile. A pasted +91 / 91 / 0 in front is dropped.
function normalizeBranchWhatsApp(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  let d = raw.replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  else if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  return /^[6-9]\d{9}$/.test(d) ? '91' + d : null;
}

const fmtBranchWhatsApp = n => `+91 ${n.slice(2, 7)} ${n.slice(7)}`;

// Read-modify-write on the freshest stored config (like approveKbCandidate), so a
// save here never undoes another edit. A rename moves the number to the new name.
// No numbers left → the key goes, so pushLead skips quietly instead of emailing.
async function saveBranchWhatsApp(oldName, name, wa) {
  const { data, error: readErr } = await db.from('settings').select('value').eq('key', 'chatbot_config').maybeSingle();
  if (readErr) return readErr;
  const fresh = mergeChatbotConfig(data?.value ? JSON.parse(data.value) : null);
  const map = { ...(fresh.branch_whatsapp || {}) };
  const before = JSON.stringify(map);
  if (oldName) delete map[oldName];
  if (wa) map[name] = wa; else delete map[name];
  if (JSON.stringify(map) === before) return null;
  if (Object.keys(map).length) fresh.branch_whatsapp = map; else delete fresh.branch_whatsapp;
  const { error } = await db.from('settings').upsert(
    { key: 'chatbot_config', value: JSON.stringify(fresh) }, { onConflict: 'key' });
  if (error) return error;
  // Keep the Settings form's copy in sync, so its Save doesn't write the old numbers back.
  if (state.chatbotConfig) {
    if (fresh.branch_whatsapp) state.chatbotConfig.branch_whatsapp = fresh.branch_whatsapp;
    else delete state.chatbotConfig.branch_whatsapp;
  }
  return null;
}

async function loadAdminBranches() {
  const [{ data: branches }, { data: cfgRow }] = await Promise.all([
    db.from('branches').select('*').order('name'),
    db.from('settings').select('value').eq('key', 'chatbot_config').maybeSingle(),
  ]);
  state.branches = branches || [];
  try { branchWhatsApp = JSON.parse(cfgRow?.value || '{}').branch_whatsapp || {}; } catch { branchWhatsApp = {}; }

  const list = document.getElementById('admin-branches-list');
  if (!branches?.length) {
    list.innerHTML = '<p class="empty-line">No branches yet.</p>';
    return;
  }

  list.innerHTML = `<table class="data-table is-stack">
    <thead><tr><th scope="col">Branch</th><th scope="col">State</th><th scope="col">PIN</th><th scope="col">Lead alerts</th><th scope="col"><span class="visually-hidden">Actions</span></th></tr></thead>
    <tbody>${branches.map(b => `
    <tr>
      <td class="is-strong">${esc(b.name)}</td>
      <td class="is-quiet">${b.state ? esc(b.state) : 'Not set'}</td>
      <td class="branch-pin">${esc(b.pin)}</td>
      <td${branchWhatsApp[b.name] ? '' : ' class="is-quiet"'}>${branchWhatsApp[b.name] ? esc(fmtBranchWhatsApp(String(branchWhatsApp[b.name]))) : 'Not set'}</td>
      <td><div class="row-actions">
        <button type="button" class="link-btn" data-area="branch" onclick="viewBranchAsAdmin('${b.id}')">View</button>
        <button type="button" class="icon-btn" title="Edit branch" aria-label="Edit ${esc(b.name)}" onclick="editBranch('${b.id}','${esc((b.name||'').replace(/'/g, "\\'"))}','${esc(b.pin)}','${esc((b.state||'').replace(/'/g, "\\'"))}')"><svg class="icon" aria-hidden="true"><use href="#i-edit"/></svg></button>
        <button type="button" class="icon-btn is-danger" title="Delete branch" aria-label="Delete ${esc(b.name)}" onclick="deleteBranch('${b.id}','${esc((b.name||'').replace(/'/g, "\\'"))}')"><svg class="icon" aria-hidden="true"><use href="#i-trash"/></svg></button>
      </div></td>
    </tr>`).join('')}</tbody></table>`;
  markOffAreas(list);
}

async function viewBranchAsAdmin(branchId) {
  const branch = state.branches.find(b => b.id === branchId);
  if (!branch) return;
  state.currentBranch = branch;
  state.cameFromAdmin = true;
  state.activeDate = getISTDate();
  saveSession('admin', branch.id);   // keep admin auth, remember which branch we're viewing
  await openDashboard();
}

// Overview KPI state — selectedBranches is array of ids, or ['all']
const ovState = { selectedBranches: ['all'], period: 'week', from: null, to: null };

async function loadAdminStats() {
  initOverviewDropdowns();
  await refreshAdminKPIs();
}

function initOverviewDropdowns() {
  // ── Branch multi-select ──
  const trigger = document.getElementById('ov-branch-trigger');
  const dropdown = document.getElementById('ov-branch-dropdown');
  const optionsWrap = document.getElementById('ov-branch-options');
  const checkAll = document.getElementById('ov-check-all');
  const labelEl = document.getElementById('ov-branch-label');
  if (!trigger || !dropdown) return;

  // Populate branch checkboxes
  optionsWrap.innerHTML = '';
  state.branches.forEach(b => {
    const lbl = document.createElement('label');
    lbl.className = 'ov-ms-option';
    lbl.innerHTML = `<input type="checkbox" value="${b.id}"><span>${esc(b.name)}</span>`;
    optionsWrap.appendChild(lbl);
  });

  function updateBranchLabel() {
    if (ovState.selectedBranches.includes('all') || !ovState.selectedBranches.length) {
      labelEl.textContent = 'All Branches';
    } else if (ovState.selectedBranches.length === 1) {
      const b = state.branches.find(x => x.id === ovState.selectedBranches[0]);
      labelEl.textContent = b ? b.name : '1 branch';
    } else {
      labelEl.textContent = ovState.selectedBranches.length + ' branches';
    }
  }

  function syncCheckboxState() {
    const isAll = ovState.selectedBranches.includes('all') || !ovState.selectedBranches.length;
    checkAll.checked = isAll;
    checkAll.indeterminate = false;
    optionsWrap.querySelectorAll('input[type="checkbox"]').forEach(cb => {
      cb.checked = isAll || ovState.selectedBranches.includes(cb.value);
    });
  }

  // Toggle dropdown
  trigger.addEventListener('click', (e) => {
    e.stopPropagation();
    const open = dropdown.style.display !== 'none';
    dropdown.style.display = open ? 'none' : 'block';
    trigger.classList.toggle('open', !open);
  });
  document.addEventListener('click', (e) => {
    if (!document.getElementById('ov-branch-multiselect')?.contains(e.target)) {
      dropdown.style.display = 'none';
      trigger.classList.remove('open');
    }
  });

  // "All" checkbox
  checkAll.addEventListener('change', () => {
    ovState.selectedBranches = ['all'];
    syncCheckboxState();
    updateBranchLabel();
    refreshAdminKPIs();
  });

  // Individual branch checkboxes
  optionsWrap.addEventListener('change', (e) => {
    const cb = e.target;
    const checked = [...optionsWrap.querySelectorAll('input:checked')].map(c => c.value);
    if (checked.length === 0) {
      ovState.selectedBranches = ['all'];
    } else {
      ovState.selectedBranches = checked;
    }
    checkAll.checked = ovState.selectedBranches.includes('all') || checked.length === state.branches.length;
    updateBranchLabel();
    refreshAdminKPIs();
  });

  syncCheckboxState();
  updateBranchLabel();

  // ── Period dropdown ──
  const periodSel = document.getElementById('ov-period-select');
  if (!periodSel) return;
  periodSel.value = 'week';
  ovState.period = 'week';
  periodSel.addEventListener('change', () => {
    ovState.period = periodSel.value;
    const customEl = document.getElementById('ov-custom-range');
    customEl.style.display = ovState.period === 'custom' ? 'block' : 'none';
    if (ovState.period !== 'custom') refreshAdminKPIs();
  });

  // Custom date inputs
  document.getElementById('ov-date-from')?.addEventListener('change', e => {
    ovState.from = e.target.value; refreshAdminKPIs();
  });
  document.getElementById('ov-date-to')?.addEventListener('change', e => {
    ovState.to = e.target.value; refreshAdminKPIs();
  });
}

async function refreshAdminKPIs() {
  const grid = document.getElementById('admin-kpi-grid');
  if (!grid) return;
  grid.innerHTML = `<div class="skel-card"></div><div class="skel-card"></div><div class="skel-card"></div><div class="skel-card"></div>`;

  const today = getISTDate();
  const ranges = getDateRanges(today);

  let from, to, label;
  switch (ovState.period) {
    case 'week':   from = ranges.weekStart;   to = ranges.weekEnd;   label = 'This Week'; break;
    case 'month':  from = ranges.monthStart;  to = ranges.monthEnd;  label = 'This Month'; break;
    case 'lweek':  from = ranges.lWeekStart;  to = ranges.lWeekEnd;  label = 'Last Week'; break;
    case 'lmonth': from = ranges.lMonthStart; to = ranges.lMonthEnd; label = 'Last Month'; break;
    case 'custom':
      from = ovState.from; to = ovState.to;
      if (!from || !to || from > to) {
        grid.innerHTML = `<p class="empty-line" style="grid-column:1/-1">Set a valid date range above</p>`;
        return;
      }
      label = 'Custom Range';
      break;
  }

  // Update range display
  const fmt = d => { const [y,m,day] = d.split('-').map(Number); return new Date(y,m-1,day).toLocaleDateString('en-IN',{day:'numeric',month:'short'}); };
  document.getElementById('ov-range-display').textContent = from === to ? fmt(from) : fmt(from) + ' to ' + fmt(to);

  // Build query
  const isAll = ovState.selectedBranches.includes('all') || !ovState.selectedBranches.length;
  let query = db.from('cashup_entries').select('amount, payment_type, branch_id').gte('entry_date', from).lte('entry_date', to);
  if (!isAll) query = query.in('branch_id', ovState.selectedBranches);
  const { data } = await query;
  const entries = data || [];

  const total = entries.reduce((s, e) => s + parseFloat(e.amount), 0);
  const scan = entries.filter(e => e.payment_type !== 'cash').reduce((s, e) => s + parseFloat(e.amount), 0);
  const cash = total - scan;

  // Count cashup days
  const { data: summaries } = await (() => {
    let q = db.from('cashup_summaries').select('entry_date, branch_id').gte('entry_date', from).lte('entry_date', to);
    if (!isAll) q = q.in('branch_id', ovState.selectedBranches);
    return q;
  })();
  const days = new Set((summaries || []).map(s => s.entry_date)).size;

  const avgDay = days > 0 ? total / days : 0;

  grid.innerHTML = `
    <div class="admin-kpi-card">
      <div class="admin-kpi-label">Total Sale</div>
      <div class="admin-kpi-value">${formatCurrency(total)}</div>
      <div class="admin-kpi-sub">${label}</div>
    </div>
    <div class="admin-kpi-card">
      <div class="admin-kpi-label">Cash</div>
      <div class="admin-kpi-value">${formatCurrency(cash)}</div>
      <div class="admin-kpi-sub">${((total > 0 ? cash/total : 0)*100).toFixed(0)}% of total</div>
    </div>
    <div class="admin-kpi-card">
      <div class="admin-kpi-label">Scan</div>
      <div class="admin-kpi-value">${formatCurrency(scan)}</div>
      <div class="admin-kpi-sub">${((total > 0 ? scan/total : 0)*100).toFixed(0)}% of total</div>
    </div>
    <div class="admin-kpi-card">
      <div class="admin-kpi-label">Avg / Day</div>
      <div class="admin-kpi-value">${formatCurrency(avgDay)}</div>
      <div class="admin-kpi-sub">Over ${days} day${days !== 1 ? 's' : ''}</div>
    </div>
  `;
}

// ============================================================
// AUTOMATIONS
// ============================================================

async function loadAutomations() {
  const list = document.getElementById('automations-list');
  if (!list) return;
  const { data, error } = await db.from('cashup_automations').select('*').order('created_at');
  if (error) { list.innerHTML = '<div class="automations-empty">Error loading automations</div>'; return; }
  if (!data || !data.length) {
    list.innerHTML = '<div class="automations-empty">No automations yet. Click Add to create one.</div>';
    return;
  }
  list.innerHTML = data.map(a => {
    const triggerLabel = a.trigger_type === 'weekly' ? `Every Sunday, ${a.trigger_mode === 'on_submit' ? 'on submit' : 'scheduled 11 pm'}`
      : a.trigger_type === 'monthly' ? `Every last day, ${a.trigger_mode === 'on_submit' ? 'on submit' : 'scheduled 11 pm'}`
      : `One-time: ${a.trigger_date || ''}`;
    const sections = (a.report_sections || []).map(s => ({
      daily_summary: 'Daily Summary', total_sale: 'Total Sales', all_transactions: 'All Transactions',
      staff_breakdown: 'By Staff', payment_breakdown: 'Payment Split', expenses: 'Expenses',
    }[s] || s)).join(', ') || 'No sections selected';
    const branchesLabel = (!a.branches || a.branches.includes('all')) ? 'All Branches'
      : a.branches.map(id => { const b = state.branches.find(x => x.id === id); return b ? b.name : id; }).join(', ');
    const lastSent = a.last_sent_at
      ? `Last sent ${new Date(a.last_sent_at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}`
      : 'Never sent';
    const actionBadge = a.action_type === 'webhook'
      ? ' <span class="tag is-violet">Webhook</span>'
      : ' <span class="tag is-info">Email</span>';
    return `<div class="item-row automation-row">
      <button type="button" class="auto-toggle ${a.is_active ? 'on' : ''}" role="switch" aria-checked="${!!a.is_active}" aria-label="${esc(a.name)}: ${a.is_active ? 'Active' : 'Paused'}" title="${a.is_active ? 'Active' : 'Paused'}" onclick="toggleAutomation('${a.id}', ${!a.is_active})"></button>
      <div class="item-main">
        <div class="item-name">${esc(a.name)}${actionBadge}</div>
        <div class="item-meta">${triggerLabel}<br>${esc(branchesLabel)}</div>
        <div class="item-meta">${esc(sections)}<br>${lastSent}</div>
      </div>
      <div class="automation-actions">
        <button type="button" class="icon-btn" title="Edit" aria-label="Edit ${esc(a.name)}" onclick="showAutomationModal('${a.id}')"><svg class="icon" aria-hidden="true"><use href="#i-edit"/></svg></button>
        <button type="button" class="icon-btn is-danger" title="Delete" aria-label="Delete ${esc(a.name)}" onclick="deleteAutomation('${a.id}', '${a.name.replace(/'/g, "\\'")}')"><svg class="icon" aria-hidden="true"><use href="#i-trash"/></svg></button>
      </div>
    </div>`;
  }).join('');
}

function _populateAutoBranchList(selectedBranches) {
  // selectedBranches: ['all'] or array of IDs
  const container = document.getElementById('auto-branch-list');
  // Remove individual branch rows (keep the "All" checkbox row)
  container.querySelectorAll('.auto-branch-item').forEach(el => el.remove());
  const isAll = !selectedBranches || selectedBranches.includes('all');
  container.querySelector('input[value="all"]').checked = isAll;
  state.branches.filter(b => b.active !== false).forEach(b => {
    const lbl = document.createElement('label');
    lbl.className = 'auto-check-label auto-branch-item';
    lbl.style.paddingLeft = '18px';
    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.value = b.id;
    chk.dataset.branchChk = '1';
    chk.checked = isAll || selectedBranches.includes(b.id);
    chk.addEventListener('change', () => {
      // If any individual branch is unchecked, uncheck "All"
      const allChk = container.querySelector('input[value="all"]');
      const indiv = container.querySelectorAll('[data-branch-chk]');
      allChk.checked = Array.from(indiv).every(c => c.checked);
    });
    lbl.appendChild(chk);
    lbl.appendChild(document.createTextNode(' ' + b.name));
    container.appendChild(lbl);
  });
}

function handleAutoBranchAll(allChk) {
  const container = document.getElementById('auto-branch-list');
  container.querySelectorAll('[data-branch-chk]').forEach(c => { c.checked = allChk.checked; });
}

function showAutomationModal(id = null) {
  const modal = document.getElementById('modal-automation');
  document.getElementById('modal-automation-title').textContent = id ? 'Edit Automation' : 'Add Automation';
  document.getElementById('auto-edit-id').value = id || '';

  if (!id) {
    document.getElementById('auto-name').value = '';
    document.getElementById('auto-trigger-type').value = 'weekly';
    document.querySelectorAll('[name="auto-trigger-mode"]')[0].checked = true;
    document.getElementById('auto-trigger-date').value = '';
    document.getElementById('auto-email-to').value = 'hospitalitybee@gmail.com';
    document.querySelectorAll('.auto-section-chk').forEach(c => {
      c.checked = ['daily_summary', 'total_sale'].includes(c.value);
    });
    _populateAutoBranchList(['all']);
    updateAutoTriggerUI('weekly');
    const actionDisplay = document.getElementById('auto-action-display');
    if (actionDisplay) actionDisplay.textContent = 'Send Email Report';
    modal.style.display = 'flex';
    return;
  }

  db.from('cashup_automations').select('*').eq('id', id).single().then(({ data }) => {
    if (!data) return;
    document.getElementById('auto-name').value = data.name;
    document.getElementById('auto-trigger-type').value = data.trigger_type;
    document.getElementById('auto-trigger-date').value = data.trigger_date || '';
    document.getElementById('auto-email-to').value = data.email_to;
    // Show/hide trigger panels first, then set the correct radio in the VISIBLE section only.
    // Both weekly and monthly sections share name="auto-trigger-mode", so setting a hidden
    // radio to checked would deselect the visible one via browser radio-group behaviour.
    updateAutoTriggerUI(data.trigger_type);
    const sectionKey = data.trigger_type === 'weekly' ? 'weekly' : data.trigger_type === 'monthly' ? 'monthly' : null;
    if (sectionKey) {
      document.querySelectorAll(`#auto-${sectionKey}-opts [name="auto-trigger-mode"]`).forEach(r => {
        r.checked = r.value === data.trigger_mode;
      });
    }
    document.querySelectorAll('.auto-section-chk').forEach(c => {
      c.checked = (data.report_sections || []).includes(c.value);
    });
    _populateAutoBranchList(data.branches || ['all']);
    // Update action type display badge
    const actionDisplay = document.getElementById('auto-action-display');
    if (actionDisplay) {
      actionDisplay.textContent = data.action_type === 'webhook' ? 'Send Webhook' : 'Send Email Report';
    }
    modal.style.display = 'flex';
  });
}

function updateAutoTriggerUI(type) {
  document.getElementById('auto-weekly-opts').style.display = type === 'weekly' ? 'flex' : 'none';
  document.getElementById('auto-monthly-opts').style.display = type === 'monthly' ? 'flex' : 'none';
  document.getElementById('auto-single-opts').style.display = type === 'single_date' ? 'block' : 'none';
  // Reset radio selection for the newly shown set
  const visibleRadio = document.querySelector(
    `#auto-${type === 'weekly' ? 'weekly' : type === 'monthly' ? 'monthly' : 'single'}-opts input[type="radio"]`
  );
  if (visibleRadio) visibleRadio.checked = true;
}

async function saveAutomation() {
  const id = document.getElementById('auto-edit-id').value;
  const name = document.getElementById('auto-name').value.trim();
  if (!name) { showToast('Enter a name for this automation', 'error'); return; }

  const trigger_type = document.getElementById('auto-trigger-type').value;
  const trigger_date = trigger_type === 'single_date' ? document.getElementById('auto-trigger-date').value : null;
  if (trigger_type === 'single_date' && !trigger_date) { showToast('Select a date', 'error'); return; }

  const selectedRadio = document.querySelector('[name="auto-trigger-mode"]:checked');
  const trigger_mode = selectedRadio ? selectedRadio.value : 'scheduled';

  const report_sections = Array.from(
    document.querySelectorAll('.auto-section-chk:checked')
  ).map(c => c.value);

  if (!report_sections.length) { showToast('Select at least one report section', 'error'); return; }

  // Collect branch selection
  const allChk = document.querySelector('#auto-branch-list input[value="all"]');
  let branches;
  if (allChk && allChk.checked) {
    branches = ['all'];
  } else {
    branches = Array.from(document.querySelectorAll('[data-branch-chk]:checked')).map(c => c.value);
    if (!branches.length) { showToast('Select at least one branch', 'error'); return; }
  }

  const email_to = document.getElementById('auto-email-to').value.trim();
  if (!email_to) { showToast('Enter a destination email', 'error'); return; }

  const record = { name, trigger_type, trigger_mode, trigger_date, report_sections, branches, email_to };
  let error;
  if (id) {
    ({ error } = await db.from('cashup_automations').update(record).eq('id', id));
  } else {
    ({ error } = await db.from('cashup_automations').insert({ ...record, action_type: 'email' }));
  }

  if (error) { showToast('Error saving automation', 'error'); return; }
  document.getElementById('modal-automation').style.display = 'none';
  showToast(id ? 'Automation updated ✓' : 'Automation created ✓', 'success');
  loadAutomations();
}

async function toggleAutomation(id, newState) {
  const { error } = await db.from('cashup_automations').update({ is_active: newState }).eq('id', id);
  if (error) { showToast('Error updating automation', 'error'); return; }
  loadAutomations();
}

async function deleteAutomation(id, name) {
  if (!confirm(`Delete automation "${name}"?`)) return;
  const { error } = await db.from('cashup_automations').delete().eq('id', id);
  if (error) { showToast('Error deleting automation', 'error'); return; }
  showToast('Automation deleted', 'success');
  loadAutomations();
}

async function checkOnSubmitAutomations(date) {
  try {
    const [y, m, d] = date.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    const dow = dt.getUTCDay(); // 0=Sun
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const isSunday = dow === 0;
    const isLastDay = d === lastDay;
    if (!isSunday && !isLastDay) return;

    const { data: automations } = await db.from('cashup_automations')
      .select('*')
      .eq('is_active', true)
      .eq('trigger_mode', 'on_submit');

    if (!automations || !automations.length) return;

    for (const auto of automations) {
      if (auto.trigger_type === 'weekly' && !isSunday) continue;
      if (auto.trigger_type === 'monthly' && !isLastDay) continue;

      // Skip if already sent today (prevents double-fire on same day)
      if (auto.last_sent_at && auto.last_sent_at.startsWith(date)) continue;

      // Determine which branches this automation covers
      const targetBranches = (!auto.branches || auto.branches.includes('all'))
        ? state.branches.filter(b => b.active !== false).map(b => b.id)
        : auto.branches;

      // Check if ALL target branches have submitted for this date
      const { data: submitted } = await db.from('cashup_summaries')
        .select('branch_id')
        .in('branch_id', targetBranches)
        .eq('entry_date', date)
        .eq('is_submitted', true);

      const submittedIds = (submitted || []).map(s => s.branch_id);
      const allSubmitted = targetBranches.every(id => submittedIds.includes(id));
      if (!allSubmitted) continue; // still waiting for other branches

      // All branches have submitted — fire the report
      const dateRange = getAutomationDateRange(auto.trigger_type, date);
      fireAutomationEmail(auto, dateRange.from, dateRange.to);
    }
  } catch (e) { console.error('checkOnSubmitAutomations error:', e); }
}

function getAutomationDateRange(trigger_type, anchorDate) {
  const [y, m, d] = anchorDate.split('-').map(Number);
  if (trigger_type === 'weekly') {
    // Mon–Sun of current week
    const dt = new Date(Date.UTC(y, m - 1, d));
    const dow = dt.getUTCDay();
    const mon = new Date(dt); mon.setUTCDate(dt.getUTCDate() - ((dow + 6) % 7));
    return { from: mon.toISOString().split('T')[0], to: anchorDate };
  } else if (trigger_type === 'monthly') {
    const first = new Date(Date.UTC(y, m - 1, 1)).toISOString().split('T')[0];
    return { from: first, to: anchorDate };
  }
  return { from: anchorDate, to: anchorDate };
}

async function fireAutomationEmail(automation, from, to) {
  const endpoint = automation.action_type === 'webhook'
    ? '/.netlify/functions/send-automation-webhook'
    : '/.netlify/functions/send-automation-report';
  const payload = JSON.stringify({ automation_id: automation.id, date_from: from, date_to: to });
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(await _authHeader()) },
        body: payload,
      });
      if (res.ok) return;
      console.warn(`Automation attempt ${attempt} failed: HTTP ${res.status}`);
    } catch (e) {
      console.warn(`Automation attempt ${attempt} error:`, e.message);
    }
    if (attempt < 3) await new Promise(r => setTimeout(r, 2000 * attempt));
  }
  console.error('Automation failed after 3 attempts');
}

// Branch CRUD
function showAddBranchModal() {
  document.getElementById('modal-branch-title').textContent = 'Add Branch';
  document.getElementById('modal-branch-name').value = '';
  document.getElementById('modal-branch-state').value = '';
  document.getElementById('modal-branch-pin').value = '';
  document.getElementById('modal-branch-wa').value = '';
  document.getElementById('modal-branch-wa').removeAttribute('aria-invalid');
  document.getElementById('modal-branch-id').value = '';
  document.getElementById('modal-branch').style.display = 'flex';
}

function editBranch(id, name, pin, stateVal) {
  document.getElementById('modal-branch-title').textContent = 'Edit Branch';
  document.getElementById('modal-branch-name').value = name;
  // The 3 branches were saved as 'Delhi (NCT)' before the option became 'Delhi' (2026-11-30).
  document.getElementById('modal-branch-state').value = stateVal === 'Delhi (NCT)' ? 'Delhi' : (stateVal || '');
  document.getElementById('modal-branch-pin').value = pin;
  document.getElementById('modal-branch-wa').value = String(branchWhatsApp[name] || '').replace(/^91(?=\d{10}$)/, '');
  document.getElementById('modal-branch-wa').removeAttribute('aria-invalid');
  document.getElementById('modal-branch-id').value = id;
  document.getElementById('modal-branch').style.display = 'flex';
}

async function saveBranchModal() {
  const name = document.getElementById('modal-branch-name').value.trim();
  const stateVal = document.getElementById('modal-branch-state').value;
  const pin = document.getElementById('modal-branch-pin').value.trim();
  const id = document.getElementById('modal-branch-id').value;

  if (!name) { showToast('Enter branch name', 'error'); return; }
  if (!/^\d{4}$/.test(pin)) { showToast('PIN must be 4 digits', 'error'); return; }
  const waInput = document.getElementById('modal-branch-wa');
  const wa = normalizeBranchWhatsApp(waInput.value);
  waInput.setAttribute('aria-invalid', String(wa === null));
  if (wa === null) { showToast('WhatsApp must be a 10-digit Indian mobile, e.g. 8855447510', 'error'); waInput.focus(); return; }
  const oldName = id ? state.branches.find(b => b.id === id)?.name : null;

  if (id) {
    await db.from('branches').update({ name, pin, state: stateVal || null }).eq('id', id);
  } else {
    await db.from('branches').insert({ name, pin, state: stateVal || null, active: true });
  }
  const waErr = await saveBranchWhatsApp(oldName, name, wa);
  if (waErr) showToast('Branch saved, but the WhatsApp number was not. Try again.', 'error');
  else showToast(id ? 'Branch updated ✓' : 'Branch added ✓', 'success');

  document.getElementById('modal-branch').style.display = 'none';
  await loadAdminBranches();
  await loadBranches();
}

function deleteBranch(id, name) {
  const modal = document.getElementById('modal-delete-branch');
  const msg = document.getElementById('modal-delete-branch-msg');
  if (msg) msg.textContent = `Are you sure you want to delete "${name}"? This cannot be undone.`;
  if (modal) modal.style.display = 'flex';

  const confirmBtn = document.getElementById('btn-delete-confirm');
  // Remove any old listener before adding a new one
  const newConfirmBtn = confirmBtn.cloneNode(true);
  confirmBtn.parentNode.replaceChild(newConfirmBtn, confirmBtn);

  newConfirmBtn.addEventListener('click', async () => {
    modal.style.display = 'none';
    await db.from('branches').update({ active: false }).eq('id', id);
    showToast('Branch removed', 'success');
    await loadAdminBranches();
    await loadBranches();
  });
}

// ============================================================
// DASHBOARD
// ============================================================

async function openDashboard() {
  // Every way in (admin "View →", a saved #/branch link) lands here.
  if (OFF_AREAS.includes('branch')) {
    showToast('The branch dashboard is not in use');
    return state.isAdmin ? openAdminPanel() : logout();
  }
  showScreen('dashboard');
  activateBranchTab('cashup');
  setRoute('#/branch/cashup');
  const branch = state.currentBranch;
  const date = state.activeDate;

  const _sidebarSub = document.getElementById('branch-sidebar-sub');
  if (_sidebarSub) _sidebarSub.textContent = branch.name;
  const _dashTitle = document.getElementById('dash-branch-title');
  if (_dashTitle) _dashTitle.textContent = branch.name;
  const today = getISTDate();
  const dateLabel = document.getElementById('dash-date-label');
  const nextBtn = document.getElementById('btn-date-next');
  if (dateLabel) dateLabel.textContent = (date === today ? 'Today — ' : '') + formatDisplayDate(date);
  if (nextBtn) nextBtn.disabled = date >= today;

  // Show loading placeholder while status loads (prevents "Not Started" flash)
  const statusCard = document.getElementById('cashup-status-card');
  if (statusCard) {
    statusCard.innerHTML = `<div class="status-info"><div class="status-dot none"></div><div><div class="status-label is-quiet">Loading…</div></div></div>`;
  }

  await loadTodayStatus(branch.id, date);
  await loadDashboardStats(branch.id, date);

  // Only check yesterday warning when viewing today
  if (date === today) {
    await checkYesterdayWarning(branch.id);
  } else {
    const w = document.getElementById('yesterday-warning');
    if (w) w.style.display = 'none';
  }
}

async function checkYesterdayWarning(branchId) {
  const w = document.getElementById('yesterday-warning');
  if (!w) return;
  const yesterday = getPrevDate(getISTDate());
  const { data: ySummary } = await db
    .from('cashup_summaries')
    .select('actual_closing_balance')
    .eq('branch_id', branchId)
    .eq('entry_date', yesterday)
    .single();

  // Show warning if no summary at all OR summary exists but no actual closing
  const isPending = !ySummary || ySummary.actual_closing_balance === null;
  w.style.display = isPending ? 'flex' : 'none';

  if (isPending) {
    // Show which date is pending in the title
    const titleEl = document.getElementById('yesterday-warning-title');
    if (titleEl) {
      const [y, m, d] = yesterday.split('-').map(Number);
      const shortDate = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short' }).format(new Date(y, m - 1, d));
      titleEl.textContent = `${shortDate} closing is pending`;
    }
    const btn = document.getElementById('btn-fix-yesterday');
    if (btn) {
      btn.onclick = () => {
        state.activeDate = yesterday;
        openCashupForm(yesterday);
      };
    }
  }
}

async function loadTodayStatus(branchId, date) {
  const statusCard = document.getElementById('cashup-status-card');
  const openBtn = document.getElementById('btn-open-cashup');

  // Non-admin staff cannot access dates older than 7 days
  const isLocked = !state.isAdmin && date < getISTDateOffset(-7);
  if (isLocked) {
    statusCard.innerHTML = `
      <div class="status-info">
        <div class="status-dot none"></div>
        <div>
          <div class="status-label is-quiet">Restricted</div>
          <div class="status-sub">Records older than 7 days are not accessible</div>
        </div>
      </div>
    `;
    openBtn.style.display = 'none';
    return;
  }
  openBtn.style.display = '';

  const { data: summary } = await db
    .from('cashup_summaries')
    .select('*')
    .eq('branch_id', branchId)
    .eq('entry_date', date)
    .single();

  const { data: entries } = await db
    .from('cashup_entries')
    .select('amount')
    .eq('branch_id', branchId)
    .eq('entry_date', date);

  const hasData = summary || (entries && entries.length > 0);
  const isFinalSubmit = summary && summary.actual_closing_balance !== null;

  if (hasData) {
    const total = (entries || []).reduce((s, e) => s + parseFloat(e.amount), 0);
    if (isFinalSubmit) {
      statusCard.innerHTML = `
        <div class="status-info">
          <div class="status-dot done"></div>
          <div>
            <div class="status-label">Complete ✓</div>
            <div class="status-sub">Total Sale: ${formatCurrency(total)} · Closing: ${formatCurrency(summary.actual_closing_balance)}</div>
          </div>
        </div>
        <button class="secondary-btn" id="btn-edit-cashup" style="font-size:13px;padding:8px 14px">Edit</button>
      `;
    } else {
      statusCard.innerHTML = `
        <div class="status-info">
          <div class="status-dot draft"></div>
          <div>
            <div class="status-label">Draft Saved</div>
            <div class="status-sub">Total Sale: ${formatCurrency(total)} · Till count pending</div>
          </div>
        </div>
        <button class="secondary-btn" id="btn-edit-cashup" style="font-size:13px;padding:8px 14px">Continue</button>
      `;
    }
    openBtn.textContent = isFinalSubmit ? 'View / Edit Cashup' : 'Continue Cashup';
    document.getElementById('btn-edit-cashup')?.addEventListener('click', () => openCashupForm(date));
  } else {
    statusCard.innerHTML = `
      <div class="status-info">
        <div class="status-dot none"></div>
        <div>
          <div class="status-label">Not Started</div>
          <div class="status-sub">${date !== getISTDate() ? 'No cashup for this date' : "Today's cashup is pending"}</div>
        </div>
      </div>
    `;
    openBtn.textContent = date !== getISTDate() ? 'Enter Cashup for This Date' : 'Enter Today\'s Cashup';
  }
}

async function loadDashboardStats(branchId, date) {
  const { weekStart, weekEnd, lWeekStart, lWeekEnd, monthStart, monthEnd, lMonthStart, lMonthEnd } = getDateRanges(date);

  const calcTotals = async (from, to) => {
    const { data } = await db
      .from('cashup_entries')
      .select('amount, payment_type')
      .eq('branch_id', branchId)
      .gte('entry_date', from)
      .lte('entry_date', to);

    if (!data || !data.length) return { total: 0, cash: 0, scan: 0 };
    const total = data.reduce((s, e) => s + parseFloat(e.amount), 0);
    const scan = data.filter(e => e.payment_type !== 'cash').reduce((s, e) => s + parseFloat(e.amount), 0);
    return { total, cash: total - scan, scan };
  };

  const [tw, lw, tm, lm] = await Promise.all([
    calcTotals(weekStart, weekEnd),
    calcTotals(lWeekStart, lWeekEnd),
    calcTotals(monthStart, monthEnd),
    calcTotals(lMonthStart, lMonthEnd),
  ]);

  // KPI cards show total only — cash/scan breakdown intentionally removed per request
  document.getElementById('stat-week-val').textContent = formatCurrency(tw.total);
  document.getElementById('stat-month-val').textContent = formatCurrency(tm.total);
  document.getElementById('stat-lweek-val').textContent = formatCurrency(lw.total);
  document.getElementById('stat-lmonth-val').textContent = formatCurrency(lm.total);
}

// ============================================================
// CASHUP FORM
// ============================================================

function getPrevDate(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  // Use UTC methods for reliable date arithmetic regardless of where the browser is running
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() - 1);
  return dt.toISOString().split('T')[0];
}

function getNextDate(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + 1);
  return dt.toISOString().split('T')[0];
}

async function navigateDashboardDate(date) {
  state.activeDate = date;
  const today = getISTDate();
  // Update label and arrow states
  const label = document.getElementById('dash-date-label');
  const prevBtn = document.getElementById('btn-date-prev');
  const nextBtn = document.getElementById('btn-date-next');
  if (label) label.textContent = (date === today ? 'Today — ' : '') + formatDisplayDate(date);
  if (nextBtn) nextBtn.disabled = date >= today;
  if (prevBtn) {
    const minDate = state.isAdmin ? null : getISTDateOffset(-7);
    prevBtn.disabled = !state.isAdmin && date <= minDate;
  }
  // Reload status and stats for the new date
  const branch = state.currentBranch;
  if (branch) {
    await Promise.all([
      loadTodayStatus(branch.id, date),
      loadDashboardStats(branch.id, date),
    ]);
    // Yesterday warning only relevant when viewing today
    if (date === today) {
      await checkYesterdayWarning(branch.id);
    } else {
      const w = document.getElementById('yesterday-warning');
      if (w) w.style.display = 'none';
    }
  }
}

async function openCashupForm(date) {
  if (OFF_AREAS.includes('branch')) return;   // openDashboard already redirected
  // Non-admin staff cannot open cashup sheets older than 7 days
  if (!state.isAdmin && date < getISTDateOffset(-7)) {
    showToast('You can only view up to 7 days back', 'error');
    return;
  }
  showScreen('cashup');
  setRoute('#/cashup/' + date);
  startLiveClock();
  const branch = state.currentBranch;

  document.getElementById('cashup-form-title').textContent = branch.name;
  document.getElementById('cashup-form-date').textContent =
    branch.name + ' — ' + formatDisplayDate(date);

  // Clear form
  document.getElementById('entries-list').innerHTML = '';
  document.getElementById('expenses-list').innerHTML = '';
  document.getElementById('extras-list').innerHTML = '';
  document.getElementById('s-less-scan').textContent = '₹0.00';
  document.getElementById('s-less-handover').value = '';
  document.getElementById('s-actual-closing').value = '';
  document.getElementById('s-notes').value = '';
  document.getElementById('variance-row').style.display = 'none';
  state.existingSummaryId = null;
  state.openingBalance = 0;

  await loadAutocompleteData(branch.id);

  // Load all data in parallel
  const prevDate = getPrevDate(date);
  const [
    { data: entries },
    { data: expenses },
    { data: extras },
    { data: summary },
    { data: prevSummary },
  ] = await Promise.all([
    db.from('cashup_entries').select('*').eq('branch_id', branch.id).eq('entry_date', date).order('sort_order'),
    db.from('cashup_expenses').select('*').eq('branch_id', branch.id).eq('entry_date', date).order('sort_order'),
    db.from('cashup_extras').select('*').eq('branch_id', branch.id).eq('entry_date', date),
    db.from('cashup_summaries').select('*').eq('branch_id', branch.id).eq('entry_date', date).single(),
    db.from('cashup_summaries').select('closing_balance').eq('branch_id', branch.id).eq('entry_date', prevDate).single(),
  ]);

  // Opening balance from previous day's closing (read-only)
  state.openingBalance = parseFloat(prevSummary?.closing_balance) || 0;
  const openingEl = document.getElementById('s-opening-display');
  if (openingEl) openingEl.textContent = formatCurrency(state.openingBalance);

  if (entries && entries.length > 0) {
    entries.forEach(e => addEntryRow(e));
  } else {
    addEntryRow();
  }

  if (expenses && expenses.length > 0) {
    expenses.forEach(e => addExpenseRow(e));
  }

  if (extras && extras.length > 0) {
    extras.forEach(e => addExtraRow(e));
  }

  if (summary) {
    state.existingSummaryId = summary.id;
    document.getElementById('s-less-handover').value = summary.less_cash_handover || '';
    document.getElementById('s-actual-closing').value = summary.actual_closing_balance != null ? summary.actual_closing_balance : '';
    document.getElementById('s-notes').value = summary.notes || '';
  }

  recalcSummary();

  // Admin can edit any date; branch staff can edit today, or yesterday ONLY if not yet submitted final
  const isYesterday = date === getPrevDate(getISTDate());
  const yesterdaySubmitted = isYesterday && summary?.actual_closing_balance !== null && summary?.actual_closing_balance !== undefined;
  const canEdit = state.isAdmin || date === getISTDate() || (isYesterday && !yesterdaySubmitted);
  const formWrap = document.getElementById('cashup-form-wrap');
  const submitSection = document.querySelector('.submit-section');
  const submitNote = document.getElementById('submit-note');
  const banner = document.getElementById('cashup-view-banner');
  if (canEdit) {
    formWrap.classList.remove('view-mode');
    if (submitSection) submitSection.style.display = 'block';
    if (submitNote) submitNote.style.display = 'block';
    if (banner) banner.style.display = 'none';
  } else {
    formWrap.classList.add('view-mode');
    if (submitSection) submitSection.style.display = 'none';
    if (submitNote) submitNote.style.display = 'none';
    if (banner) banner.style.display = 'block';
  }
}

function addEntryRow(data = {}) {
  const list = document.getElementById('entries-list');
  const id = 'er-' + Date.now() + Math.random().toString(36).slice(2);
  const div = document.createElement('div');
  div.className = 'entry-row';
  div.id = id;
  div.dataset.dbId = data.id || '';
  div.innerHTML = `
    <div>
      <input type="text" class="entry-input e-product" placeholder="Product / Service"
        value="${esc(data.product_service || '')}" autocomplete="off">
    </div>
    <div>
      <input type="text" class="entry-input e-name" placeholder="Name"
        value="${esc(data.customer_name || '')}" autocomplete="off">
    </div>
    <div class="entry-cell-amount">
      <span class="currency-prefix">₹</span>
      <input type="number" class="entry-input e-amount" placeholder="0" step="0.01" min="0"
        value="${data.amount || ''}">
    </div>
    <div>
      <select class="entry-select e-type">
        ${paymentModeOptions(data.payment_type)}
      </select>
    </div>
    <div class="staff-dropdown-wrap">
      <input type="hidden" class="e-staff" value="${esc(data.staff || '')}">
      <div class="staff-trigger" onclick="toggleStaffDropdown(this)">
        <span class="staff-trigger-text">${data.staff ? esc(data.staff) : '— Staff —'}</span>
        <span class="staff-chevron">▾</span>
      </div>
      <div class="staff-panel" style="display:none"></div>
    </div>
    <div>
      <button class="del-row-btn" onclick="removeRow('${id}')">×</button>
    </div>
  `;
  list.appendChild(div);

  div.querySelectorAll('.e-amount, .e-type').forEach(el => {
    el.addEventListener('input', recalcSummary);
    el.addEventListener('change', recalcSummary);
  });

  const productInput = div.querySelector('.e-product');
  const nameInput = div.querySelector('.e-name');
  bindAutocomplete(productInput, 'products');
  bindAutocomplete(nameInput, 'names');
}

function addExpenseRow(data = {}) {
  const list = document.getElementById('expenses-list');
  const id = 'exp-' + Date.now() + Math.random().toString(36).slice(2);
  const div = document.createElement('div');
  div.className = 'expense-row';
  div.id = id;
  div.dataset.dbId = data.id || '';
  div.innerHTML = `
    <div>
      <input type="text" class="entry-input exp-reason" placeholder="Expense reason"
        value="${esc(data.reason || '')}" autocomplete="off">
    </div>
    <div class="entry-cell-amount">
      <span class="currency-prefix">₹</span>
      <input type="number" class="entry-input exp-amount" placeholder="0" step="0.01" min="0"
        value="${data.amount || ''}">
    </div>
    <div>
      <button class="del-row-btn" onclick="removeRow('${id}')">×</button>
    </div>
  `;
  list.appendChild(div);

  div.querySelector('.exp-amount').addEventListener('input', recalcSummary);
}

function addExtraRow(data = {}) {
  const list = document.getElementById('extras-list');
  const id = 'ext-' + Date.now() + Math.random().toString(36).slice(2);
  const div = document.createElement('div');
  div.className = 'extra-row';
  div.id = id;
  div.dataset.dbId = data.id || '';
  div.innerHTML = `
    <div>
      <input type="text" class="entry-input extra-reason" placeholder="Reason (e.g. float top-up)"
        value="${esc(data.reason || '')}" autocomplete="off">
    </div>
    <div class="entry-cell-amount">
      <span class="currency-prefix">₹</span>
      <input type="number" class="entry-input extra-amount" placeholder="0" step="0.01" min="0"
        value="${data.amount || ''}">
    </div>
    <div>
      <button class="del-row-btn" onclick="removeRow('${id}')">×</button>
    </div>
  `;
  list.appendChild(div);
  div.querySelector('.extra-amount').addEventListener('input', recalcSummary);
}

// ── Staff custom dropdown (portal-based — renders at body level to escape overflow:hidden) ───
let _staffActiveWrap = null;

function _getOrCreatePortalPanel() {
  let panel = document.getElementById('staff-portal-panel');
  if (!panel) {
    panel = document.createElement('div');
    panel.id = 'staff-portal-panel';
    panel.className = 'staff-panel';
    panel.style.display = 'none';
    panel.style.position = 'fixed';
    // Stop ALL clicks inside the panel from reaching the document close-handler
    panel.addEventListener('click', e => e.stopPropagation());
    document.body.appendChild(panel);
  }
  return panel;
}

function buildStaffPanel(panel) {
  if (!_staffActiveWrap) return;
  const current = _staffActiveWrap.querySelector('.e-staff').value;
  const items = state.staffList.map(s => `
    <div class="staff-option${s === current ? ' active' : ''}" onclick="pickStaff('${s.replace(/'/g,"\\'")}')">
      <span>${esc(s)}</span>
      <button class="staff-del-btn" onclick="event.stopPropagation();deleteStaffMember('${s.replace(/'/g,"\\'")}')">×</button>
    </div>`).join('');
  panel.innerHTML = items + `<div class="staff-add-row">
    <div class="staff-add-trigger" onclick="showStaffInput(this)">+ Add Staff</div>
  </div>`;
}

function toggleStaffDropdown(trigger) {
  const wrap = trigger.parentElement;
  const panel = _getOrCreatePortalPanel();
  const isOpen = panel.style.display !== 'none' && _staffActiveWrap === wrap;
  closeAllStaffPanels();
  if (!isOpen) {
    _staffActiveWrap = wrap;
    buildStaffPanel(panel);
    // position under the trigger
    const rect = trigger.getBoundingClientRect();
    panel.style.left = rect.left + 'px';
    panel.style.top = (rect.bottom + 4) + 'px';
    panel.style.width = Math.max(rect.width, 240) + 'px';
    panel.style.display = 'block';
  }
}

function closeAllStaffPanels() {
  const panel = document.getElementById('staff-portal-panel');
  if (panel) panel.style.display = 'none';
  _staffActiveWrap = null;
}

function pickStaff(name) {
  if (!_staffActiveWrap) return;
  _staffActiveWrap.querySelector('.e-staff').value = name;
  _staffActiveWrap.querySelector('.staff-trigger-text').textContent = name;
  closeAllStaffPanels();
}

function showStaffInput(addTrigger) {
  const row = addTrigger.parentElement;
  row.style.cssText = 'display:flex;align-items:center;gap:var(--space-xs);padding:var(--space-xs);border-top:1px solid var(--color-rule)';
  row.innerHTML = `
    <input class="staff-add-input" type="text" placeholder="Name...">
    <button class="staff-add-confirm" onclick="confirmAddStaff(this)" title="Add staff">✓</button>`;
  const inp = row.querySelector('.staff-add-input');
  inp.focus();
  inp.addEventListener('keydown', e => {
    if (e.key === 'Enter') confirmAddStaff(row.querySelector('.staff-add-confirm'));
    if (e.key === 'Escape') closeAllStaffPanels();
  });
}

async function confirmAddStaff(btn) {
  const inp = btn.previousElementSibling;
  const name = inp.value.trim().toUpperCase();
  if (!name) return;
  if (state.staffList.includes(name)) { showToast('Already in list', 'error'); return; }
  const { error } = await db.from('staff_members').insert({ name, name_key: name });
  if (error) { showToast('Save failed: ' + error.message, 'error'); return; }
  state.staffList.push(name);
  state.staffList.sort();
  if (_staffActiveWrap) {
    _staffActiveWrap.querySelector('.e-staff').value = name;
    _staffActiveWrap.querySelector('.staff-trigger-text').textContent = name;
  }
  closeAllStaffPanels();
  showToast(`${name} added ✓`, 'success');
}

async function deleteStaffMember(name) {
  const { error } = await db.from('staff_members').delete().eq('name_key', name);
  if (error) { showToast('Delete failed', 'error'); return; }
  state.staffList = state.staffList.filter(s => s !== name);
  document.querySelectorAll('.staff-dropdown-wrap').forEach(wrap => {
    const hidden = wrap.querySelector('.e-staff');
    if (hidden.value === name) {
      hidden.value = '';
      wrap.querySelector('.staff-trigger-text').textContent = '— Staff —';
    }
  });
  // rebuild panel if open
  const panel = document.getElementById('staff-portal-panel');
  if (panel && panel.style.display !== 'none') buildStaffPanel(panel);
  showToast(`${name} removed`, 'success');
}

function removeRow(id) {
  document.getElementById(id)?.remove();
  recalcSummary();
}

function recalcSummary() {
  let totalSale = 0, totalScan = 0;
  document.querySelectorAll('.entry-row').forEach(row => {
    const amt = parseFloat(row.querySelector('.e-amount')?.value) || 0;
    const type = row.querySelector('.e-type')?.value;
    totalSale += amt;
    if (type !== 'cash') totalScan += amt;
  });

  let totalExtras = 0;
  document.querySelectorAll('.extra-row').forEach(row => {
    totalExtras += parseFloat(row.querySelector('.extra-amount')?.value) || 0;
  });

  let totalExp = 0;
  document.querySelectorAll('.expense-row').forEach(row => {
    totalExp += parseFloat(row.querySelector('.exp-amount')?.value) || 0;
  });

  const opening = state.openingBalance || 0;
  const lessScan = totalScan;
  const lessHandover = parseFloat(document.getElementById('s-less-handover')?.value) || 0;

  const balance1 = opening + totalSale;
  const cashBalance = balance1 - lessScan;
  const balance2 = cashBalance - lessHandover;
  const closing = balance2 + totalExtras - totalExp;

  state.lastCalculatedClosing = closing;

  document.getElementById('s-total-sale').textContent = formatCurrency(totalSale);
  document.getElementById('s-balance-1').textContent = formatCurrency(balance1);
  document.getElementById('s-less-scan').textContent = formatCurrency(lessScan);
  document.getElementById('s-cash-balance').textContent = formatCurrency(cashBalance);
  document.getElementById('s-balance-2').textContent = formatCurrency(balance2);
  document.getElementById('s-add-extra').textContent = formatCurrency(totalExtras);
  document.getElementById('s-less-exp').textContent = formatCurrency(totalExp);
  document.getElementById('s-closing').textContent = formatCurrency(closing);
  document.getElementById('entries-total').textContent = formatCurrency(totalSale);
  document.getElementById('expenses-total').textContent = formatCurrency(totalExp);
  const extTotalEl = document.getElementById('extras-total');
  if (extTotalEl) extTotalEl.textContent = formatCurrency(totalExtras);

  // Variance
  const actualEl = document.getElementById('s-actual-closing');
  const varianceRow = document.getElementById('variance-row');
  const varianceEl = document.getElementById('s-variance');
  if (actualEl && actualEl.value !== '' && varianceRow && varianceEl) {
    const actual = parseFloat(actualEl.value) || 0;
    const variance = actual - closing;
    varianceRow.style.display = 'flex';
    if (Math.abs(variance) < 0.01) {
      varianceEl.textContent = '✓ All good';
      varianceEl.className = 'summary-value variance-zero';
    } else if (variance > 0) {
      varianceEl.textContent = '+' + formatCurrency(variance) + ' over';
      varianceEl.className = 'summary-value variance-positive';
    } else {
      varianceEl.textContent = formatCurrency(Math.abs(variance)) + ' short';
      varianceEl.className = 'summary-value variance-negative';
    }
  } else if (varianceRow) {
    varianceRow.style.display = 'none';
  }
}

// ============================================================
// SAVE CASHUP
// ============================================================

async function saveCashup(isFinal = false) {
  const draftBtn = document.getElementById('btn-save-draft');
  const finalBtn = document.getElementById('btn-submit-final');
  const activeBtn = isFinal ? finalBtn : draftBtn;
  if (activeBtn) { activeBtn.disabled = true; activeBtn.textContent = 'Saving…'; }

  // Final submit requires actual closing to be filled
  if (isFinal) {
    const actualVal = document.getElementById('s-actual-closing').value;
    if (actualVal === '' || actualVal === null) {
      showToast('Enter Actual Closing (till count) before submitting final', 'error');
      if (activeBtn) { activeBtn.disabled = false; activeBtn.textContent = 'Submit Final'; }
      document.getElementById('s-actual-closing').focus();
      return;
    }
  }

  const branch = state.currentBranch;
  const date = state.activeDate;

  // Safety guard: staff can only save today or yesterday (grace exception)
  const yesterday = getPrevDate(getISTDate());
  if (!state.isAdmin && date !== getISTDate() && date !== yesterday) {
    showToast('You can only edit today\'s or yesterday\'s cashup', 'error');
    const draftBtnG = document.getElementById('btn-save-draft');
    const finalBtnG = document.getElementById('btn-submit-final');
    if (draftBtnG) { draftBtnG.disabled = false; draftBtnG.textContent = 'Save Draft'; }
    if (finalBtnG) { finalBtnG.disabled = false; finalBtnG.textContent = 'Submit Final'; }
    return;
  }

  // Every entry that has an amount must have a Product/Service filled in.
  // (Auto-capture can prefill amount + payment mode + branch, but not the product
  // label — staff fill that. Validate on FINAL submit, before any DB write.)
  if (isFinal) {
    const rows = [...document.querySelectorAll('.entry-row')];
    let firstBad = null;
    rows.forEach(row => {
      const prodEl = row.querySelector('.e-product');
      const amt = parseFloat(row.querySelector('.e-amount')?.value) || 0;
      const prod = prodEl?.value?.trim() || '';
      if (amt > 0 && !prod) {
        prodEl?.classList.add('field-error');
        if (!firstBad) firstBad = prodEl;
      } else {
        prodEl?.classList.remove('field-error');
      }
    });
    if (firstBad) {
      showToast('Every entry with an amount needs a Product/Service — fill the highlighted rows.', 'error');
      if (activeBtn) { activeBtn.disabled = false; activeBtn.textContent = 'Submit Final'; }
      firstBad.scrollIntoView({ behavior: 'smooth', block: 'center' });
      firstBad.focus();
      return;
    }
  }

  try {
    // Delete existing rows for this date before re-inserting
    const [delEntries, delExpenses, delExtras] = await Promise.all([
      db.from('cashup_entries').delete().eq('branch_id', branch.id).eq('entry_date', date),
      db.from('cashup_expenses').delete().eq('branch_id', branch.id).eq('entry_date', date),
      db.from('cashup_extras').delete().eq('branch_id', branch.id).eq('entry_date', date),
    ]);
    if (delEntries.error) throw delEntries.error;
    if (delExpenses.error) throw delExpenses.error;
    if (delExtras.error) throw delExtras.error;

    const entryRows = [...document.querySelectorAll('.entry-row')];
    const entryData = entryRows.map((row, i) => ({
      branch_id: branch.id,
      entry_date: date,
      product_service: row.querySelector('.e-product')?.value?.trim() || '',
      customer_name: row.querySelector('.e-name')?.value?.trim() || '',
      amount: parseFloat(row.querySelector('.e-amount')?.value) || 0,
      payment_type: row.querySelector('.e-type')?.value || 'cash',
      staff: row.querySelector('.e-staff')?.value?.trim() || '',
      sort_order: i,
    })).filter(e => e.product_service || e.amount > 0);

    if (entryData.length > 0) {
      const { error: entryErr } = await db.from('cashup_entries').insert(entryData);
      if (entryErr) throw entryErr;
    }

    const expenseRows = [...document.querySelectorAll('.expense-row')];
    const expenseData = expenseRows.map((row, i) => ({
      branch_id: branch.id,
      entry_date: date,
      reason: row.querySelector('.exp-reason')?.value?.trim() || '',
      amount: parseFloat(row.querySelector('.exp-amount')?.value) || 0,
      sort_order: i,
    })).filter(e => e.reason || e.amount > 0);

    if (expenseData.length > 0) {
      const { error: expErr } = await db.from('cashup_expenses').insert(expenseData);
      if (expErr) throw expErr;
    }

    const extraRows = [...document.querySelectorAll('.extra-row')];
    const extraData = extraRows.map((row) => ({
      branch_id: branch.id,
      entry_date: date,
      reason: row.querySelector('.extra-reason')?.value?.trim() || '',
      amount: parseFloat(row.querySelector('.extra-amount')?.value) || 0,
    })).filter(e => e.reason || e.amount > 0);

    if (extraData.length > 0) {
      const { error: extErr } = await db.from('cashup_extras').insert(extraData);
      if (extErr) throw extErr;
    }

    const actualClosingVal = document.getElementById('s-actual-closing').value;
    const actualClosing = actualClosingVal !== '' ? parseFloat(actualClosingVal) : null;
    const closingBalance = state.lastCalculatedClosing || 0;
    const variance = actualClosing !== null ? actualClosing - closingBalance : null;

    const summaryData = {
      branch_id: branch.id,
      entry_date: date,
      opening_balance: state.openingBalance || 0,
      less_cash_handover: parseFloat(document.getElementById('s-less-handover').value) || 0,
      add_extra: extraData.reduce((s, e) => s + e.amount, 0),
      closing_balance: closingBalance,
      actual_closing_balance: actualClosing,
      variance: variance,
      notes: document.getElementById('s-notes').value?.trim() || '',
      // is_submitted mirrors the app's "final" definition (actual closing entered).
      // The on-submit automation gate queries is_submitted=true, so this must be set.
      is_submitted: actualClosing !== null,
      submitted_at: actualClosing !== null ? new Date().toISOString() : null,
      updated_at: new Date().toISOString(),
    };

    const { error: sumErr } = await db
      .from('cashup_summaries')
      .upsert(summaryData, { onConflict: 'branch_id,entry_date' });

    if (sumErr) throw sumErr;

    // Variance alert — delete any existing alert for this date then insert fresh
    if (variance !== null && Math.abs(variance) >= 0.01) {
      await db.from('cashup_alerts').delete().eq('branch_id', branch.id).eq('entry_date', date);
      const { error: alertErr } = await db.from('cashup_alerts').insert({
        branch_id: branch.id,
        branch_name: branch.name,
        entry_date: date,
        calculated_closing: closingBalance,
        actual_closing: actualClosing,
        variance: variance,
      });
      if (alertErr) console.error('Alert insert error:', alertErr);
      // Fire-and-forget email
      fetch('/.netlify/functions/send-variance-alert', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          branch_name: branch.name,
          entry_date: date,
          calculated_closing: closingBalance,
          actual_closing: actualClosing,
          variance: variance,
        }),
      }).catch(() => {});
    }

    // Fire on_submit automations if this is a final submission
    if (isFinal) checkOnSubmitAutomations(date);

    showToast(isFinal ? 'Cashup submitted ✓' : 'Draft saved ✓', 'success');
    setTimeout(async () => {
      // Always return to today's view — prevents stale status when submitting a previous day's cashup
      state.activeDate = getISTDate();
      await openDashboard();
    }, 1000);

  } catch (err) {
    console.error('Save error:', err);
    const msg = err?.message || err?.details || 'Unknown error';
    showToast(state.isAdmin ? `Save failed: ${msg}` : 'Error saving. Try again.', 'error');
  } finally {
    const draftBtnF = document.getElementById('btn-save-draft');
    const finalBtnF = document.getElementById('btn-submit-final');
    if (draftBtnF) { draftBtnF.disabled = false; draftBtnF.textContent = 'Save Draft'; }
    if (finalBtnF) { finalBtnF.disabled = false; finalBtnF.textContent = 'Submit Final'; }
  }
}

// ============================================================
// AUTOCOMPLETE (Smart Fill)
// ============================================================

async function loadAutocompleteData(branchId) {
  const [{ data: productData }, { data: nameData }, { data: staffData }] = await Promise.all([
    db.from('cashup_entries').select('product_service').eq('branch_id', branchId)
      .not('product_service', 'is', null).neq('product_service', ''),
    db.from('cashup_entries').select('customer_name').eq('branch_id', branchId)
      .not('customer_name', 'is', null).neq('customer_name', ''),
    db.from('staff_members').select('name').order('name'),
  ]);

  const products = [...new Set((productData || []).map(r => r.product_service).filter(Boolean))].sort();
  const names = [...new Set((nameData || []).map(r => r.customer_name).filter(Boolean))].sort();
  state.staffList = (staffData || []).map(r => r.name).filter(Boolean);
  state.autocompleteData = { products, names };
}

function bindAutocomplete(input, type) {
  const dropdown = document.getElementById('autocomplete-dropdown');

  input.addEventListener('focus', () => showAutocomplete(input, type));
  input.addEventListener('input', () => showAutocomplete(input, type));
  input.addEventListener('blur', () => setTimeout(() => { dropdown.style.display = 'none'; }, 150));
}

function showAutocomplete(input, type) {
  const dropdown = document.getElementById('autocomplete-dropdown');
  const val = input.value.toLowerCase();
  const list = state.autocompleteData[type] || [];
  const matches = val ? list.filter(item => item.toLowerCase().includes(val)) : list;

  if (!matches.length) { dropdown.style.display = 'none'; return; }

  const rect = input.getBoundingClientRect();
  dropdown.style.left = rect.left + 'px';
  dropdown.style.top = (rect.bottom + window.scrollY + 2) + 'px';
  dropdown.style.width = rect.width + 'px';
  dropdown.style.display = 'block';

  dropdown.innerHTML = matches.slice(0, 8).map(m =>
    `<div class="autocomplete-item">${esc(m)}</div>`
  ).join('');

  dropdown.querySelectorAll('.autocomplete-item').forEach(item => {
    item.addEventListener('mousedown', (e) => {
      e.preventDefault();
      input.value = item.textContent;
      dropdown.style.display = 'none';
      recalcSummary();
    });
  });
}

// ============================================================
// REPORTS
// ============================================================

let reportState = {
  preset: 'today',
  from: null,
  to: null,
  branch: 'all',
};

function getISTDateOffset(offsetDays) {
  // Use getISTDate() as base and UTC arithmetic to avoid timezone shifts
  const today = getISTDate();
  const [y, m, d] = today.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + offsetDays);
  return dt.toISOString().split('T')[0];
}

function getPresetRange(preset) {
  const today = getISTDate();
  const [y, m] = today.split('-').map(Number);

  switch (preset) {
    case 'today':
      return { from: today, to: today };
    case 'week': {
      const dt = new Date(Date.UTC(y, m - 1, parseInt(today.split('-')[2])));
      const dow = dt.getUTCDay();
      const mon = new Date(dt); mon.setUTCDate(dt.getUTCDate() - ((dow + 6) % 7));
      return { from: mon.toISOString().split('T')[0], to: today };
    }
    case 'month': {
      const first = new Date(Date.UTC(y, m - 1, 1)).toISOString().split('T')[0];
      return { from: first, to: today };
    }
    case 'lastmonth': {
      const first = new Date(Date.UTC(y, m - 2, 1)).toISOString().split('T')[0];
      const last = new Date(Date.UTC(y, m - 1, 0)).toISOString().split('T')[0];
      return { from: first, to: last };
    }
    default:
      return null;
  }
}

function updateReportsRangeDisplay() {
  const el = document.getElementById('reports-range-display');
  if (!el) return;
  const { from, to } = reportState;
  if (!from || !to) { el.textContent = ''; return; }
  const fmt = d => {
    const [y, m, day] = d.split('-').map(Number);
    return new Date(y, m - 1, day).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
  };
  el.textContent = from === to ? fmt(from) : fmt(from) + ' → ' + fmt(to);
}

let _reportsTabInit = false;
function initReportsTab() {
  if (!_reportsTabInit) {
    document.querySelectorAll('.report-preset-btn[data-preset]').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.report-preset-btn[data-preset]').forEach(x => x.classList.remove('active'));
        btn.classList.add('active');
        reportState.preset = btn.dataset.preset;
        if (btn.dataset.preset === 'custom') {
          document.getElementById('reports-custom-range').style.display = 'block';
          const today = getPresetRange('today').from;
          document.getElementById('report-date-from').value = reportState.from || today;
          document.getElementById('report-date-to').value = reportState.to || today;
        } else {
          document.getElementById('reports-custom-range').style.display = 'none';
          const r = getPresetRange(btn.dataset.preset);
          reportState.from = r.from;
          reportState.to = r.to;
          updateReportsRangeDisplay();
        }
      });
    });
    document.getElementById('report-date-from').addEventListener('change', e => {
      reportState.from = e.target.value; updateReportsRangeDisplay();
    });
    document.getElementById('report-date-to').addEventListener('change', e => {
      reportState.to = e.target.value; updateReportsRangeDisplay();
    });
    document.getElementById('btn-run-report').addEventListener('click', () => {
      if (!reportState.from || !reportState.to) { showToast('Select a date range first', 'error'); return; }
      if (reportState.from > reportState.to) { showToast('"From" must be before "To"', 'error'); return; }
      runReport();
    });
    _reportsTabInit = true;
  }

  // Populate branch buttons
  const branchFilter = document.getElementById('reports-branch-filter');
  branchFilter.innerHTML = `<button class="report-preset-btn active" data-branch="all">All Branches</button>`;
  state.branches.forEach(b => {
    const btn = document.createElement('button');
    btn.className = 'report-preset-btn';
    btn.dataset.branch = b.id;
    btn.textContent = b.name;
    btn.addEventListener('click', () => {
      branchFilter.querySelectorAll('.report-preset-btn').forEach(x => x.classList.remove('active'));
      btn.classList.add('active');
      reportState.branch = b.id;
    });
    branchFilter.appendChild(btn);
  });
  branchFilter.querySelector('[data-branch="all"]').addEventListener('click', function() {
    branchFilter.querySelectorAll('.report-preset-btn').forEach(x => x.classList.remove('active'));
    this.classList.add('active');
    reportState.branch = 'all';
  });

  // Reset to "This Month" each time tab opens
  const defaultPreset = 'month';
  document.querySelectorAll('.report-preset-btn[data-preset]').forEach(b => b.classList.toggle('active', b.dataset.preset === defaultPreset));
  const range = getPresetRange(defaultPreset);
  reportState.from = range.from;
  reportState.to = range.to;
  reportState.preset = defaultPreset;
  document.getElementById('reports-custom-range').style.display = 'none';
  updateReportsRangeDisplay();
}

// ============================================================
// REPORTS ENGINE
// ============================================================

// Rebuilt from state.paymentModes by rebuildPaymentLabels(); seeded with defaults here.
let PT_LABEL = {
  cash: 'Cash', scan: 'Scan', upi: 'UPI', icici_machine: 'ICICI Machine',
  pinelab: 'PINELAB', bajaj_finance: 'Bajaj Finance', savein: 'SaveIN', cheque: 'Cheque'
};

let _pendingCharts = [];
let _chartInstances = {};

function fmtDate(d) {
  if (!d) return '';
  const [y, m, day] = d.split('-').map(Number);
  return new Date(y, m - 1, day).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
}

function fmtDateFull(d) {
  if (!d) return '';
  const [y, m, day] = d.split('-').map(Number);
  return new Date(y, m - 1, day).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
}

function getDatesInRange(from, to) {
  const dates = [];
  const [fy, fm, fd] = from.split('-').map(Number);
  const [ty, tm, td] = to.split('-').map(Number);
  let cur = new Date(Date.UTC(fy, fm - 1, fd));
  const end = new Date(Date.UTC(ty, tm - 1, td));
  while (cur <= end) {
    dates.push(cur.toISOString().split('T')[0]);
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return dates;
}

function ptBadge(type) {
  const label = PT_LABEL[type] || type;
  const cls = type === 'cash' ? 'cash' : type === 'scan' ? 'scan' : type === 'upi' ? 'upi' : 'other';
  return `<span class="rpt-badge ${cls}">${esc(label)}</span>`;
}

function tokenColor(name) {
  const ctx = (tokenColor.ctx ||= document.createElement('canvas').getContext('2d', { willReadFrequently: true }));
  ctx.clearRect(0, 0, 1, 1);
  ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue(name).trim() || 'gray';
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  return `rgb(${r}, ${g}, ${b})`;
}

function queueChart(id, type, data, options) {
  _pendingCharts.push({ id, type, data, options });
}

function renderAllCharts() {
  Object.values(_chartInstances).forEach(c => { try { c.destroy(); } catch(e) {} });
  _chartInstances = {};
  _pendingCharts.forEach(({ id, type, data, options }) => {
    const canvas = document.getElementById(id);
    if (!canvas) return;
    _chartInstances[id] = new Chart(canvas, { type, data, options });
  });
  _pendingCharts = [];
}

async function runReport() {
  const { from, to, branch } = reportState;
  const showStaff = true;

  const output = document.getElementById('reports-output');
  output.innerHTML = '<div class="loading-wrap"><div class="spinner"></div><span class="is-quiet">Loading report…</span></div>';

  try {
    let eQ = db.from('cashup_entries').select('*').gte('entry_date', from).lte('entry_date', to).order('entry_date').order('sort_order');
    let xQ = db.from('cashup_expenses').select('*').gte('entry_date', from).lte('entry_date', to).order('entry_date').order('sort_order');
    let sQ = db.from('cashup_summaries').select('*').gte('entry_date', from).lte('entry_date', to).order('entry_date');
    if (branch !== 'all') {
      eQ = eQ.eq('branch_id', branch);
      xQ = xQ.eq('branch_id', branch);
      sQ = sQ.eq('branch_id', branch);
    }
    const [{ data: entries }, { data: expenses }, { data: summaries }] = await Promise.all([eQ, xQ, sQ]);

    const dates = getDatesInRange(from, to);
    const branchMap = Object.fromEntries(state.branches.map(b => [b.id, b.name]));
    const showBranch = branch === 'all' && state.branches.length > 1;
    const branchLabel = branch === 'all' ? 'All Branches' : (branchMap[branch] || branch);
    const now = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

    const E = entries || [], EX = expenses || [], S = summaries || [];

    // KPIs
    const totalSale    = E.reduce((s, e) => s + parseFloat(e.amount || 0), 0);
    const cashSale     = E.filter(e => e.payment_type === 'cash').reduce((s, e) => s + parseFloat(e.amount || 0), 0);
    const nonCashSale  = totalSale - cashSale;
    const totalExp     = EX.reduce((s, e) => s + parseFloat(e.amount || 0), 0);
    const totalHandover = S.reduce((s, r) => s + parseFloat(r.less_cash_handover || 0), 0);
    const totalAdded   = S.reduce((s, r) => s + parseFloat(r.add_extra || 0), 0);

    // Payment types present (non-cash only for donut, all for pills)
    const payTypes = [...new Set(E.map(e => e.payment_type).filter(Boolean))];

    // ── Header ───────────────────────────────────────────────────
    let html = `
      <div class="rpt-header">
        <div class="rpt-header-info">
          <div class="rpt-header-title">Cashup Report — ${esc(branchLabel)}</div>
          <div class="rpt-header-sub">${from === to ? fmtDateFull(from) : fmtDateFull(from) + ' → ' + fmtDateFull(to)} &nbsp;·&nbsp; Generated ${esc(now)}</div>
        </div>
      </div>`;

    // ── KPI grid ─────────────────────────────────────────────────
    html += `<div class="rpt-kpi-grid">
      <div class="rpt-kpi-card accent"><div class="rpt-kpi-label">Total Sale</div><div class="rpt-kpi-value">${formatCurrency(totalSale)}</div></div>
      <div class="rpt-kpi-card green"><div class="rpt-kpi-label">Cash Sale</div><div class="rpt-kpi-value">${formatCurrency(cashSale)}</div></div>
      <div class="rpt-kpi-card"><div class="rpt-kpi-label">Non-Cash Sale</div><div class="rpt-kpi-value">${formatCurrency(nonCashSale)}</div></div>
      <div class="rpt-kpi-card red"><div class="rpt-kpi-label">Expenses</div><div class="rpt-kpi-value">${formatCurrency(totalExp)}</div></div>
      <div class="rpt-kpi-card blue"><div class="rpt-kpi-label">Handovers</div><div class="rpt-kpi-value">${formatCurrency(totalHandover)}</div></div>
      <div class="rpt-kpi-card"><div class="rpt-kpi-label">Cash Added</div><div class="rpt-kpi-value">${formatCurrency(totalAdded)}</div></div>
    </div>`;

    // ── Trend chart (stacked bar + total line) ────────────────────
    if (dates.length > 1 && E.length) {
      const chartId = 'chart-trend-' + Date.now();
      const dailyCash    = dates.map(d => E.filter(e => e.entry_date === d && e.payment_type === 'cash').reduce((s, e) => s + parseFloat(e.amount || 0), 0));
      const dailyNonCash = dates.map(d => E.filter(e => e.entry_date === d && e.payment_type !== 'cash').reduce((s, e) => s + parseFloat(e.amount || 0), 0));
      const dailyTotal   = dates.map((_, i) => dailyCash[i] + dailyNonCash[i]);
      queueChart(chartId, 'bar', {
        labels: dates.map(fmtDate),
        datasets: [
          { label: 'Cash',     data: dailyCash,    backgroundColor: tokenColor('--color-success'), borderRadius: 4, stack: 'a' },
          { label: 'Non-Cash', data: dailyNonCash, backgroundColor: tokenColor('--color-gold'), borderRadius: 4, stack: 'a' },
          { type: 'line', label: 'Total', data: dailyTotal, borderColor: tokenColor('--color-ink-2'), backgroundColor: 'transparent',
            tension: 0.3, pointRadius: 3, borderWidth: 2, order: 0 }
        ]
      }, {
        plugins: { legend: { position: 'bottom', labels: { font: { size: 11 }, boxWidth: 12 } } },
        scales: {
          y: { stacked: true, ticks: { callback: v => '₹' + (v >= 1000 ? (v/1000).toFixed(0) + 'k' : v), font: { size: 11 } }, grid: { color: tokenColor('--color-rule') } },
          x: { ticks: { font: { size: 11 } }, grid: { display: false } }
        },
        responsive: true, maintainAspectRatio: true
      });
      html += `<div class="rpt-section"><div class="rpt-section-title">Daily Sales Trend</div>
        <div class="rpt-chart-wrap"><canvas id="${chartId}" height="220"></canvas></div></div>`;
    }

    // ── All Transactions (one table, filterable) ──────────────────
    html += buildTransactionsSection(E, showBranch, branchMap, showStaff, payTypes);

    // ── Top Performers ────────────────────────────────────────────
    html += buildTopBranchesSection(E, branchMap);
    html += buildTopStaffSection(E);
    html += buildTopClientsSection(E);

    // ── Expenses ──────────────────────────────────────────────────
    html += buildExpensesSection(EX, showBranch, branchMap);

    // ── Daily Summary (collapsible) ───────────────────────────────
    html += buildDailySummarySection(E, EX, S, dates, showBranch, branchMap);

    output.innerHTML = html;
    renderAllCharts();

  } catch (err) {
    output.innerHTML = `<p class="empty-line is-error">Error: ${esc(err.message)}</p>`;
  }
}

// ── Transactions table with filter pills ─────────────────────────
function buildTransactionsSection(entries, showBranch, branchMap, showStaff, payTypes) {
  if (!entries.length) return rptSection('All Transactions', null, '<div class="rpt-no-data">No transactions for this period</div>');
  const total = entries.reduce((s, e) => s + parseFloat(e.amount || 0), 0);

  const pills = [`<button class="rpt-filter-pill active" onclick="applyTxFilter('all',this)">All</button>`];
  payTypes.forEach(pt => {
    pills.push(`<button class="rpt-filter-pill" onclick="applyTxFilter('${esc(pt)}',this)">${esc(PT_LABEL[pt] || pt)}</button>`);
  });

  const cols = ['Date', ...(showBranch ? ['Branch'] : []), 'Product / Service', 'Customer', ...(showStaff ? ['Staff'] : []), 'Type', 'Amount'];
  const rows = entries.map(e => {
    const amt = parseFloat(e.amount || 0);
    return `<tr class="rpt-tx-row" data-pay-type="${esc(e.payment_type)}" data-amount="${amt}">
      <td>${fmtDate(e.entry_date)}</td>
      ${showBranch ? `<td>${esc(branchMap[e.branch_id] || '')}</td>` : ''}
      <td>${esc(e.product_service || '—')}</td>
      <td>${esc(e.customer_name || '—')}</td>
      ${showStaff ? `<td>${esc(e.staff || '—')}</td>` : ''}
      <td>${ptBadge(e.payment_type)}</td>
      <td class="amt">${formatCurrency(amt)}</td>
    </tr>`;
  }).join('');

  const tfoot = `<tr><td colspan="${cols.length - 1}" style="font-weight:700">Total</td><td class="amt" id="rpt-tx-total">${formatCurrency(total)}</td></tr>`;
  const ths = cols.map(c => `<th${c === 'Amount' ? ' class="amt"' : ''}>${c}</th>`).join('');
  const tableContent = `
    <div class="rpt-filter-pills">${pills.join('')}</div>
    <div class="rpt-table-wrap"><table class="rpt-table" id="rpt-tx-table">
      <thead><tr>${ths}</tr></thead>
      <tbody>${rows}</tbody>
      <tfoot>${tfoot}</tfoot>
    </table></div>`;

  return `<div class="rpt-section">
    <div class="rpt-section-header">
      <div>
        <div class="rpt-section-title">All Transactions</div>
        <div class="rpt-section-kpi">${formatCurrency(total)}</div>
      </div>
      <button class="rpt-tx-export-btn" onclick="exportTransactionsToDoc()"><svg class="icon" aria-hidden="true"><use href="#i-download"/></svg> Export .doc</button>
    </div>
    ${tableContent}
  </div>`;
}

function exportTransactionsToDoc() {
  const table = document.getElementById('rpt-tx-table');
  if (!table) { showToast('No transactions to export', 'error'); return; }

  // Get active filter label
  const activePill = document.querySelector('.rpt-filter-pill.active');
  const filterLabel = activePill ? activePill.textContent.trim() : 'All';

  // Capture only visible rows
  const thead = table.querySelector('thead').outerHTML;
  const visibleRows = [...table.querySelectorAll('tbody .rpt-tx-row')]
    .filter(r => r.style.display !== 'none')
    .map(r => {
      // Replace badge spans with plain text for .doc
      const clone = r.cloneNode(true);
      clone.querySelectorAll('.rpt-badge').forEach(b => {
        b.style.cssText = 'display:inline-block;padding:1px 6px;border-radius:8px;font-size:11px;font-weight:600;background:#f3f4f6;';
      });
      return clone.outerHTML;
    }).join('');

  const totalEl = document.getElementById('rpt-tx-total');
  const totalText = totalEl ? totalEl.textContent : '';
  const colCount = table.querySelector('thead tr')?.children.length || 6;
  const tfoot = `<tfoot><tr><td colspan="${colCount - 1}" style="font-weight:700;padding:7px 10px;border-top:2px solid #e5e7eb">Total</td><td style="text-align:right;font-weight:700;padding:7px 10px;border-top:2px solid #e5e7eb">${totalText}</td></tr></tfoot>`;

  const { from, to, branch } = reportState;
  const branchMap = Object.fromEntries(state.branches.map(b => [b.id, b.name]));
  const bLabel = branch === 'all' ? 'All Branches' : (branchMap[branch] || branch);
  const dateRange = from === to ? fmtDateFull(from) : `${fmtDateFull(from)} → ${fmtDateFull(to)}`;
  const now = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

  const styles = `
    body { font-family: Arial, sans-serif; font-size: 13px; color: #374151; max-width: 900px; margin: 0 auto; padding: 24px; }
    h2 { font-size: 18px; font-weight: 700; color: #111827; margin: 0 0 4px; }
    .sub { font-size: 12px; color: #6b7280; margin-bottom: 20px; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th { background: #f9fafb; color: #6b7280; font-weight: 600; font-size: 11px; text-transform: uppercase; letter-spacing: 0.4px; padding: 7px 10px; text-align: left; border-bottom: 2px solid #e5e7eb; }
    td { padding: 7px 10px; border-bottom: 1px solid #f3f4f6; }
    .amt { text-align: right; font-weight: 600; }
  `;

  const html = `<html><head><meta charset="UTF-8"><style>${styles}</style></head><body>
    <h2>Transactions — ${bLabel}${filterLabel !== 'All' ? ' · ' + filterLabel : ''}</h2>
    <div class="sub">${dateRange} &nbsp;·&nbsp; Generated ${now}</div>
    <table>${thead}<tbody>${visibleRows}</tbody>${tfoot}</table>
  </body></html>`;

  const blob = new Blob([html], { type: 'application/msword' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  const fnBranch = bLabel.replace(/\s+/g, '_');
  const fnFilter = filterLabel !== 'All' ? `_${filterLabel.replace(/\s+/g, '')}` : '';
  a.download = `Transactions_${fnBranch}${fnFilter}_${from}_to_${to}.doc`;
  a.click();
  URL.revokeObjectURL(a.href);
  showToast('Transactions exported ✓', 'success');
}

function applyTxFilter(type, btn) {
  document.querySelectorAll('.rpt-filter-pill').forEach(p => p.classList.remove('active'));
  btn.classList.add('active');
  let visibleTotal = 0;
  document.querySelectorAll('.rpt-tx-row').forEach(row => {
    const show = type === 'all' || row.dataset.payType === type;
    row.style.display = show ? '' : 'none';
    if (show) visibleTotal += parseFloat(row.dataset.amount || 0);
  });
  const el = document.getElementById('rpt-tx-total');
  if (el) el.textContent = formatCurrency(visibleTotal);
}

// ── Top Performing Branches ───────────────────────────────────────
function buildTopBranchesSection(entries, branchMap) {
  if (!entries.length) return '';
  const totals = {};
  entries.forEach(e => {
    const name = branchMap[e.branch_id] || e.branch_id;
    totals[name] = (totals[name] || 0) + parseFloat(e.amount || 0);
  });
  const ranked = Object.entries(totals).sort((a, b) => b[1] - a[1]);
  if (ranked.length < 2) return ''; // only show if more than 1 branch
  const grandTotal = ranked.reduce((s, [, v]) => s + v, 0);
  
  const rows = ranked.map(([name, total], i) => {
    const pct = grandTotal > 0 ? ((total / grandTotal) * 100).toFixed(1) : 0;
    return `<tr>
      <td class="rpt-rank">${i + 1}</td>
      <td style="font-weight:600">${esc(name)}</td>
      <td class="amt">${formatCurrency(total)}</td>
      <td style="width:140px">
        <div class="rpt-bar">
          <div class="rpt-bar-fill" style="width:${pct}%"></div>
        </div>
      </td>
      <td class="rpt-pct">${pct}%</td>
    </tr>`;
  }).join('');
  const table = `<div class="rpt-table-wrap"><table class="rpt-table">
    <thead><tr><th></th><th>Branch</th><th class="amt">Total Sale</th><th>Share</th><th></th></tr></thead>
    <tbody>${rows}</tbody>
  </table></div>`;
  return rptSection('Top Performing Branches', null, table);
}

// ── Top Performing Staff ──────────────────────────────────────────
function buildTopStaffSection(entries) {
  if (!entries.length) return '';
  const totals = {};
  entries.forEach(e => {
    const name = (e.staff || '').trim().replace(/\./g, '').replace(/\s+/g, ' ').toUpperCase();
    if (!name) return;
    totals[name] = (totals[name] || 0) + parseFloat(e.amount || 0);
  });
  const ranked = Object.entries(totals).sort((a, b) => b[1] - a[1]).slice(0, 5);
  if (!ranked.length) return '';
  const top = ranked[0][1];
  
  const rows = ranked.map(([name, total], i) => {
    const pct = top > 0 ? ((total / top) * 100).toFixed(1) : 0;
    return `<tr>
      <td class="rpt-rank">${i + 1}</td>
      <td style="font-weight:600">${esc(name)}</td>
      <td class="amt">${formatCurrency(total)}</td>
      <td style="width:140px">
        <div class="rpt-bar">
          <div class="rpt-bar-fill is-info" style="width:${pct}%"></div>
        </div>
      </td>
      <td class="rpt-pct">${pct}%</td>
    </tr>`;
  }).join('');
  const table = `<div class="rpt-table-wrap"><table class="rpt-table">
    <thead><tr><th></th><th>Staff</th><th class="amt">Total Sale</th><th>vs. #1</th><th></th></tr></thead>
    <tbody>${rows}</tbody>
  </table></div>`;
  return rptSection('Top 5 Staff', null, table);
}

// ── Top Paying Clients ────────────────────────────────────────────
function buildTopClientsSection(entries) {
  if (!entries.length) return '';
  const totals = {};
  entries.forEach(e => {
    const name = (e.customer_name || '').trim().replace(/\./g, '').replace(/\s+/g, ' ').toUpperCase();
    if (!name) return;
    totals[name] = (totals[name] || 0) + parseFloat(e.amount || 0);
  });
  const ranked = Object.entries(totals).sort((a, b) => b[1] - a[1]).slice(0, 5);
  if (!ranked.length) return '';
  const top = ranked[0][1];
  
  const rows = ranked.map(([name, total], i) => {
    const pct = top > 0 ? ((total / top) * 100).toFixed(1) : 0;
    return `<tr>
      <td class="rpt-rank">${i + 1}</td>
      <td style="font-weight:600">${esc(name)}</td>
      <td class="amt">${formatCurrency(total)}</td>
      <td style="width:140px">
        <div class="rpt-bar">
          <div class="rpt-bar-fill is-success" style="width:${pct}%"></div>
        </div>
      </td>
      <td class="rpt-pct">${pct}%</td>
    </tr>`;
  }).join('');
  const table = `<div class="rpt-table-wrap"><table class="rpt-table">
    <thead><tr><th></th><th>Client</th><th class="amt">Total Spent</th><th>vs. #1</th><th></th></tr></thead>
    <tbody>${rows}</tbody>
  </table></div>`;
  return rptSection('Top 5 Clients', null, table);
}

// ── Expenses table ────────────────────────────────────────────────
function buildExpensesSection(expenses, showBranch, branchMap) {
  const total = expenses.reduce((s, e) => s + parseFloat(e.amount || 0), 0);
  const cols = ['Date', ...(showBranch ? ['Branch'] : []), 'Reason', 'Amount'];
  let rows = expenses.map(e => `<tr>
    <td>${fmtDate(e.entry_date)}</td>
    ${showBranch ? `<td>${esc(branchMap[e.branch_id] || '')}</td>` : ''}
    <td>${esc(e.reason || '—')}</td>
    <td class="amt">${formatCurrency(parseFloat(e.amount || 0))}</td>
  </tr>`).join('');
  if (!expenses.length) rows = `<tr><td colspan="${cols.length}" class="rpt-no-data">No expenses for this period</td></tr>`;
  else rows += `<tr><tfoot><td colspan="${cols.length - 1}" style="font-weight:700">Total</td><td class="amt">${formatCurrency(total)}</td></tfoot></tr>`;
  const tableContent = `<div class="rpt-table-wrap"><table class="rpt-table" id="rpt-exp-table">
    <thead><tr>${cols.map(c => `<th${c === 'Amount' ? ' class="amt"' : ''}>${c}</th>`).join('')}</tr></thead>
    <tbody>${rows}</tbody>
  </table></div>`;
  return `<div class="rpt-section">
    <div class="rpt-section-header">
      <div>
        <div class="rpt-section-title">Expenses</div>
        ${expenses.length ? `<div class="rpt-section-kpi">${formatCurrency(total)}</div>` : ''}
      </div>
      ${expenses.length ? `<button class="rpt-tx-export-btn" onclick="exportExpensesToDoc()"><svg class="icon" aria-hidden="true"><use href="#i-download"/></svg> Export .doc</button>` : ''}
    </div>
    ${tableContent}
  </div>`;
}

function exportExpensesToDoc() {
  const table = document.getElementById('rpt-exp-table');
  if (!table) { showToast('No expenses to export', 'error'); return; }

  const { from, to, branch } = reportState;
  const branchMap = Object.fromEntries(state.branches.map(b => [b.id, b.name]));
  const bLabel = branch === 'all' ? 'All Branches' : (branchMap[branch] || branch);
  const dateRange = from === to ? fmtDateFull(from) : `${fmtDateFull(from)} → ${fmtDateFull(to)}`;
  const now = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

  const styles = `
    body { font-family: Arial, sans-serif; font-size: 13px; color: #374151; max-width: 900px; margin: 0 auto; padding: 24px; }
    h2 { font-size: 18px; font-weight: 700; color: #111827; margin: 0 0 4px; }
    .sub { font-size: 12px; color: #6b7280; margin-bottom: 20px; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th { background: #f9fafb; color: #6b7280; font-weight: 600; font-size: 11px; text-transform: uppercase; letter-spacing: 0.4px; padding: 7px 10px; text-align: left; border-bottom: 2px solid #e5e7eb; }
    td { padding: 7px 10px; border-bottom: 1px solid #f3f4f6; }
    .amt { text-align: right; font-weight: 600; }
    tfoot td { font-weight: 700; border-top: 2px solid #e5e7eb; border-bottom: none; }
  `;

  const html = `<html><head><meta charset="UTF-8"><style>${styles}</style></head><body>
    <h2>Expenses — ${bLabel}</h2>
    <div class="sub">${dateRange} &nbsp;·&nbsp; Generated ${now}</div>
    ${table.outerHTML}
  </body></html>`;

  const blob = new Blob([html], { type: 'application/msword' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `Expenses_${bLabel.replace(/\s+/g, '_')}_${from}_to_${to}.doc`;
  a.click();
  URL.revokeObjectURL(a.href);
  showToast('Expenses exported ✓', 'success');
}

// ── Daily Summary (collapsible) ───────────────────────────────────
function buildDailySummarySection(entries, expenses, summaries, dates, showBranch, branchMap) {
  if (!summaries.length) return '';
  const cols = ['Date', ...(showBranch ? ['Branch'] : []), 'Total Sale', 'Cash', 'Non-Cash', 'Handover', 'Expenses', 'Closing Bal'];
  const amtCols = new Set(['Total Sale', 'Cash', 'Non-Cash', 'Handover', 'Expenses', 'Closing Bal']);
  const ths = cols.map(c => `<th${amtCols.has(c) ? ' class="amt"' : ''}>${c}</th>`).join('');

  const rows = summaries.map(s => {
    const bid = s.branch_id;
    const d = s.entry_date;
    const dayE = entries.filter(e => e.branch_id === bid && e.entry_date === d);
    const dayX = expenses.filter(e => e.branch_id === bid && e.entry_date === d);
    const dayTotal = dayE.reduce((a, e) => a + parseFloat(e.amount || 0), 0);
    const dayCash  = dayE.filter(e => e.payment_type === 'cash').reduce((a, e) => a + parseFloat(e.amount || 0), 0);
    const dayExp   = dayX.reduce((a, e) => a + parseFloat(e.amount || 0), 0);
    const handover = parseFloat(s.less_cash_handover || 0);
    const closing  = parseFloat(s.closing_balance || 0);
    return `<tr>
      <td>${fmtDate(d)}</td>
      ${showBranch ? `<td>${esc(branchMap[bid] || '')}</td>` : ''}
      <td class="amt">${formatCurrency(dayTotal)}</td>
      <td class="amt">${formatCurrency(dayCash)}</td>
      <td class="amt">${formatCurrency(dayTotal - dayCash)}</td>
      <td class="amt">${handover > 0 ? formatCurrency(handover) : '—'}</td>
      <td class="amt">${dayExp > 0 ? formatCurrency(dayExp) : '—'}</td>
      <td class="amt">${formatCurrency(closing)}</td>
    </tr>`;
  }).join('');

  const tableContent = `<div class="rpt-table-wrap"><table class="rpt-table">
    <thead><tr>${ths}</tr></thead><tbody>${rows}</tbody>
  </table></div>`;

  return `<div class="rpt-section">
    <button class="rpt-summary-toggle" onclick="toggleDailySummary(this)">
      <span class="toggle-arrow">▶</span>&nbsp; Daily Summary
    </button>
    <div class="rpt-daily-body" style="display:none">${tableContent}</div>
  </div>`;
}

function toggleDailySummary(btn) {
  btn.classList.toggle('open');
  const body = btn.nextElementSibling;
  body.style.display = body.style.display === 'none' ? '' : 'none';
}

function rptSection(title, kpi, body) {
  return `<div class="rpt-section">
    <div class="rpt-section-title">${title}</div>
    ${kpi ? `<div class="rpt-section-kpi">${kpi}</div>` : ''}
    ${body}
  </div>`;
}

async function exportReportToDoc() {
  const output = document.getElementById('reports-output');
  if (!output || output.querySelector('.reports-empty-state')) { showToast('Run a report first', 'error'); return; }

  // Capture charts as images
  Object.entries(_chartInstances).forEach(([id, chart]) => {
    const canvas = document.getElementById(id);
    if (!canvas) return;
    const img = document.createElement('img');
    img.src = canvas.toDataURL('image/png');
    img.style.cssText = 'max-width:100%;margin-bottom:16px;display:block';
    canvas.parentNode.replaceChild(img, canvas);
  });

  const styles = `
    body { font-family: Arial, sans-serif; font-size: 13px; color: #374151; max-width: 800px; margin: 0 auto; padding: 20px; }
    .rpt-header { padding: 16px; background: #f9fafb; border: 1px solid #e5e7eb; border-radius: 4px; margin-bottom: 16px; }
    .rpt-header-title { font-size: 18px; font-weight: 700; color: #111827; }
    .rpt-header-sub { font-size: 12px; color: #6b7280; margin-top: 4px; }
    .rpt-export-btn { display: none; }
    .rpt-section { background: #fff; border: 1px solid #e5e7eb; border-radius: 4px; padding: 16px; margin-bottom: 16px; page-break-inside: avoid; }
    .rpt-section-title { font-size: 14px; font-weight: 700; margin-bottom: 4px; }
    .rpt-section-kpi { font-size: 22px; font-weight: 800; color: #C4922A; margin-bottom: 12px; }
    .rpt-chart-wrap { margin-bottom: 14px; }
    .rpt-chart-wrap img { max-width: 100%; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th { background: #f9fafb; color: #6b7280; font-weight: 600; font-size: 11px; padding: 7px 10px; text-align: left; border-bottom: 1px solid #e5e7eb; }
    td { padding: 7px 10px; border-bottom: 1px solid #f3f4f6; }
    .amt { text-align: right; font-weight: 600; }
    .rpt-badge { padding: 1px 6px; border-radius: 8px; font-size: 11px; font-weight: 600; background: #f3f4f6; }
    .rpt-badge.cash { background: #dcfce7; } .rpt-badge.scan { background: #dbeafe; }
    .rpt-badge.upi { background: #ede9fe; } .rpt-badge.other { background: #fef3c7; }
    tfoot td { font-weight: 700; border-top: 2px solid #e5e7eb; border-bottom: none; }
  `;

  const html = `<html><head><meta charset="UTF-8"><style>${styles}</style></head><body>${output.innerHTML}</body></html>`;
  const blob = new Blob([html], { type: 'application/msword' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);

  const { from, to, branch } = reportState;
  const branchMap = Object.fromEntries(state.branches.map(b => [b.id, b.name]));
  const bLabel = branch === 'all' ? 'All' : (branchMap[branch] || branch).replace(/\s+/g, '_');
  a.download = `CashupReport_${bLabel}_${from}_to_${to}.doc`;
  a.click();
  URL.revokeObjectURL(a.href);

  showToast('Report exported ✓', 'success');

  // Re-render charts (we replaced canvases with images for export)
  runReport();
}

// ============================================================
// EVENT BINDINGS
// ============================================================

function bindGlobalEvents() {
  // Close staff dropdowns when clicking outside
  document.addEventListener('click', e => {
    if (!e.target.closest('.staff-dropdown-wrap') && !e.target.closest('#staff-portal-panel')) closeAllStaffPanels();
  });

  document.getElementById('login-form').addEventListener('submit', signIn);

  // Branch panel — logout / back-to-admin
  function branchExit() {
    if (state.cameFromAdmin) {
      state.cameFromAdmin = false;
      saveSession('admin', null);
      openAdminPanel();
    } else {
      logout();
    }
  }
  document.getElementById('btn-branch-logout')?.addEventListener('click', branchExit);
  document.getElementById('btn-branch-logout-mobile')?.addEventListener('click', branchExit);

  // Branch side-panel tab switching (Daily Cashup / Emails / Leads)
  document.querySelectorAll('.sidebar-item[data-btab], .bottom-nav-item[data-btab]').forEach(btn => {
    btn.addEventListener('click', () => switchBranchTab(btn.dataset.btab));
  });

  document.getElementById('btn-open-cashup').addEventListener('click', () => {
    openCashupForm(state.activeDate);
  });

  // Date navigator — prev/next arrows
  document.getElementById('btn-date-prev').addEventListener('click', () => {
    const prev = getPrevDate(state.activeDate);
    const minDate = state.isAdmin ? null : getISTDateOffset(-7);
    if (!state.isAdmin && prev < minDate) return;
    navigateDashboardDate(prev);
  });

  document.getElementById('btn-date-next').addEventListener('click', () => {
    const next = getNextDate(state.activeDate);
    const today = getISTDate();
    if (next <= today) navigateDashboardDate(next);
  });

  // Date navigator — click label to open calendar picker
  document.getElementById('dash-date-badge').addEventListener('click', () => {
    const picker = document.getElementById('dash-date-picker');
    picker.max = getISTDate();
    picker.min = state.isAdmin ? '' : getISTDateOffset(-7);
    picker.value = state.activeDate;
    picker.showPicker?.();
    picker.focus();
  });

  document.getElementById('dash-date-picker').addEventListener('change', (e) => {
    const val = e.target.value;
    const today = getISTDate();
    const minDate = state.isAdmin ? null : getISTDateOffset(-7);
    if (!val || val > today) return;
    if (!state.isAdmin && val < minDate) return;
    navigateDashboardDate(val);
  });

  // Cashup form
  document.getElementById('btn-cashup-back').addEventListener('click', () => {
    stopLiveClock();
    openDashboard();
  });

  document.getElementById('btn-add-entry').addEventListener('click', () => addEntryRow());
  document.getElementById('btn-add-expense').addEventListener('click', () => addExpenseRow());
  document.getElementById('btn-add-extra-row').addEventListener('click', () => addExtraRow());
  document.getElementById('btn-save-draft').addEventListener('click', () => saveCashup(false));
  document.getElementById('btn-submit-final').addEventListener('click', () => saveCashup(true));

  ['s-less-handover', 's-actual-closing'].forEach(id => {
    document.getElementById(id)?.addEventListener('input', recalcSummary);
  });

  // Admin Panel — exit (sidebar + mobile) → full logout to home
  document.getElementById('btn-admin-panel-back')?.addEventListener('click', logout);
  document.getElementById('btn-admin-panel-back-mobile')?.addEventListener('click', logout);

  // Admin sidebar + bottom nav tab switching (switchAdminTab is global)
  document.querySelectorAll('.sidebar-item[data-tab], .bottom-nav-item[data-tab]').forEach(btn => {
    btn.addEventListener('click', () => switchAdminTab(btn.dataset.tab));
  });

  document.getElementById('btn-add-branch-admin').addEventListener('click', showAddBranchModal);

  // Automations
  loadAutomations();
  document.getElementById('btn-add-automation').addEventListener('click', () => showAutomationModal());
  document.getElementById('btn-automation-cancel').addEventListener('click', () => {
    document.getElementById('modal-automation').style.display = 'none';
  });
  document.getElementById('modal-automation').addEventListener('click', (e) => {
    if (e.target === document.getElementById('modal-automation'))
      document.getElementById('modal-automation').style.display = 'none';
  });
  document.getElementById('btn-automation-save').addEventListener('click', saveAutomation);
  document.getElementById('auto-trigger-type').addEventListener('change', (e) => {
    updateAutoTriggerUI(e.target.value);
  });

  // Clear the "Product/Service required" highlight as soon as staff start typing
  document.addEventListener('input', (e) => {
    if (e.target?.classList?.contains('e-product')) e.target.classList.remove('field-error');
  });

  // Payment Modes (admin settings)
  document.getElementById('btn-add-payment-mode')?.addEventListener('click', addPaymentMode);
  document.getElementById('new-payment-mode-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); addPaymentMode(); }
  });

  // Instagram comment automation (admin settings)
  document.getElementById('btn-add-comment-rule')?.addEventListener('click', addCommentRule);

  // Chatbot config (admin settings)
  document.getElementById('btn-save-chatbot-config')?.addEventListener('click', saveChatbotConfigFromForm);

  // Branch modal
  document.getElementById('btn-modal-cancel').addEventListener('click', () => {
    document.getElementById('modal-branch').style.display = 'none';
  });
  document.getElementById('btn-modal-save').addEventListener('click', saveBranchModal);

  // Delete branch confirmation modal
  document.getElementById('btn-delete-cancel').addEventListener('click', () => {
    document.getElementById('modal-delete-branch').style.display = 'none';
  });

  // Close autocomplete on scroll
  window.addEventListener('scroll', () => {
    document.getElementById('autocomplete-dropdown').style.display = 'none';
  });
}

// ============================================================
// DATE UTILITIES
// ============================================================

function getISTDate() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: CONFIG.TIMEZONE }).format(new Date());
}

function formatDisplayDate(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  return new Intl.DateTimeFormat('en-IN', {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric'
  }).format(date);
}

function formatDateSeparator(dateStr) {
  const today   = new Date();
  const msgDate = new Date(dateStr + 'T00:00:00');
  const diff    = Math.floor((today - msgDate) / 86400000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return msgDate.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

function formatConvoTime(isoStr) {
  const date    = new Date(isoStr);
  const now     = new Date();
  const diffMs  = now - date;
  const diffDay = Math.floor(diffMs / 86400000);

  if (diffDay === 0) return date.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true });
  if (diffDay === 1) return 'Yesterday';
  if (diffDay < 7)  return date.toLocaleDateString('en-IN', { weekday: 'short' });
  return date.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
}

function getDateRanges(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  // Use UTC throughout for reliable date arithmetic
  const today = new Date(Date.UTC(y, m - 1, d));

  const dow = today.getUTCDay();
  const diffToMon = (dow === 0 ? -6 : 1 - dow);
  const weekStart = new Date(today); weekStart.setUTCDate(today.getUTCDate() + diffToMon);
  const weekEnd = new Date(weekStart); weekEnd.setUTCDate(weekStart.getUTCDate() + 6);

  const lWeekStart = new Date(weekStart); lWeekStart.setUTCDate(weekStart.getUTCDate() - 7);
  const lWeekEnd = new Date(weekEnd); lWeekEnd.setUTCDate(weekEnd.getUTCDate() - 7);

  const monthStart = new Date(Date.UTC(y, m - 1, 1));
  const monthEnd = new Date(Date.UTC(y, m, 0));

  const lMonthStart = new Date(Date.UTC(y, m - 2, 1));
  const lMonthEnd = new Date(Date.UTC(y, m - 1, 0));

  const fmt = dt => dt.toISOString().split('T')[0];
  return {
    weekStart: fmt(weekStart), weekEnd: fmt(weekEnd),
    lWeekStart: fmt(lWeekStart), lWeekEnd: fmt(lWeekEnd),
    monthStart: fmt(monthStart), monthEnd: fmt(monthEnd),
    lMonthStart: fmt(lMonthStart), lMonthEnd: fmt(lMonthEnd),
  };
}

// ============================================================
// CURRENCY + UTILS
// ============================================================

function formatCurrency(amount) {
  const n = parseFloat(amount) || 0;
  return CONFIG.CURRENCY + n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function esc(str) {
  return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Strip a trailing " (@handle)" from a stored lead name so the card shows the
// person's name ("Gaurav Soni"), not the noisy handle. Older IG leads were stored
// as "Name (@user)"; new ones are stored bare (see buildDisplayName in
// meta-service.js). Only matches an "@…" parenthetical, so a real name that
// happens to end in "(…)" is untouched.
function leadDisplayName(name) {
  return String(name || '').replace(/\s*\(@[^)]*\)\s*$/, '').trim();
}

let toastTimer;
function showToast(msg, type = '') {
  const toast = document.getElementById('toast');
  toast.textContent = msg;
  toast.className = 'toast show' + (type ? ' ' + type : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.className = 'toast'; }, 2800);
}

// ============================================================
// BOOT
// ============================================================

document.addEventListener('DOMContentLoaded', init);
