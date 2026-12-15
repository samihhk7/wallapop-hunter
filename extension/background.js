// CompuSam Auto-send — background worker.
//
// Every minute, while it's switched on:
//  1. reads your Wallapop inbox (your own logged-in session in this Chrome) and
//     hands new messages to CompuSam, whose team decides the replies;
//  2. sends the next message in the queue — replies first, then new offers — by
//     opening that chat in a small window of its own (Wallapop only draws its chat
//     box on screen, so a hidden tab doesn't work), putting the message in the box and
//     pressing Send (in dry-run mode it only fills the box).
//
// Deliberately plain: one message at a time with a gap between them, nothing out
// during quiet hours, at most your daily number of NEW offers (the server enforces
// both), and it stops itself if Wallapop shows a CAPTCHA, a login page or
// anything unexpected.

const API = 'https://wallapop-hunter-api-production.up.railway.app';
const INBOX_URL = 'https://api.wallapop.com/bff/messaging/inbox?page_size=30&max_messages=15';
const CHAT_URL = 'https://es.wallapop.com/app/chat';
const MIN_GAP_MS = 60_000;        // at least a minute between two messages
const AWAY_SECONDS = 60;           // no keyboard or mouse for this long: you've stepped away
const COVERED_PAUSE_MS = 10 * 60_000; // after a covered window, while you're at the computer: try again this often
const PAGE_TIMEOUT_MS = 45_000;
const SEND_TIMEOUT_MS = 75_000;   // one message, start to finish; after that its window is closed

chrome.runtime.onInstalled.addListener(async (details) => {
  const s = await chrome.storage.local.get(['dryRun', 'enabled', 'lastStatus']);
  // 1.2.0 switched itself off when Wallapop's 5-minute login pass ran out; that's
  // handled now, so undo that one kind of stop (any other stop stays as it is).
  const loginStop = /^Stopped: (your Wallapop session expired|not logged in to Wallapop)/.test(s.lastStatus || '');
  await chrome.storage.local.set({ dryRun: s.dryRun ?? true, enabled: loginStop || (s.enabled ?? false), busy: false, inboxError: null });
  if (loginStop) await log('Updated: Wallapop logins are renewed automatically now. Auto-send is back on.');
  // Up to 1.2.1 messages were sent from hidden background tabs, which could get stuck
  // half-loaded and still send later. Close those leftover chat tabs.
  if (details?.reason === 'update' && /^1\.2\.[01]$/.test(details.previousVersion || '')) {
    const stale = (await chrome.tabs.query({ url: 'https://es.wallapop.com/app/chat*' }))
      .filter(t => !t.active && !t.pinned && /[?&](itemId|conversationId)=/.test(t.url || ''));
    for (const t of stale) await chrome.tabs.remove(t.id).catch(() => {});
    if (stale.length) await log(`Updated: closed ${stale.length} stuck background chat tab${stale.length > 1 ? 's' : ''} from the old version.`);
  }
  await closeLeftoverSendWindow();
  chrome.alarms.create('tick', { periodInMinutes: 1 });
});
chrome.runtime.onStartup.addListener(async () => {
  await chrome.storage.local.set({ busy: false });
  await closeLeftoverSendWindow();
  chrome.alarms.create('tick', { periodInMinutes: 1 });
});

async function closeLeftoverSendWindow() {
  const { sendWindowId } = await chrome.storage.local.get('sendWindowId');
  if (sendWindowId) await closeSendWindow(sendWindowId);
}
chrome.alarms.onAlarm.addListener(a => { if (a.name === 'tick') tick(); });
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.type === 'run-now') { tick(true).then(r => reply(r)); return true; }
  return false;
});

async function log(text) {
  const { history = [] } = await chrome.storage.local.get('history');
  history.unshift({ at: new Date().toISOString(), text });
  await chrome.storage.local.set({ history: history.slice(0, 30), lastStatus: text });
}

async function api(path, key, init = {}) {
  const r = await fetch(`${API}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', 'X-CompuSam-Key': key, ...(init.headers || {}) },
  });
  const json = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(json.error || `HTTP ${r.status}`);
  return json;
}

// ─── 1. Inbox ────────────────────────────────────────────────
// Wallapop's login pass (the accessToken cookie) only lasts about 5 minutes, and
// Wallapop's own page gets a new one each time it loads. So the extension keeps
// one pinned Wallapop tab and reloads it when the pass is about to run out:
// the same as you opening Wallapop, nothing more.
async function readPass() {
  const c = await chrome.cookies.get({ url: 'https://es.wallapop.com', name: 'accessToken' });
  return c?.value ? decodeURIComponent(c.value) : null;
}

function minutesLeft(pass) {
  try {
    const p = JSON.parse(atob(pass.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    return typeof p.exp === 'number' ? (p.exp * 1000 - Date.now()) / 60_000 : Infinity;
  } catch {
    return Infinity; // can't tell: just try it
  }
}

const good = (pass) => !!pass && minutesLeft(pass) > 1;

async function renewPass() {
  const { passTabId, renewWaitUntil = 0 } = await chrome.storage.local.get(['passTabId', 'renewWaitUntil']);
  if (Date.now() < renewWaitUntil) return;
  let tab = passTabId ? await chrome.tabs.get(passTabId).catch(() => null) : null;
  // You took that tab somewhere else: leave it to you and open a new one
  if (tab && !tab.url?.startsWith('https://es.wallapop.com/')) tab = null;
  // After a Chrome restart the pinned tab comes back with a new id: adopt it
  if (!tab) [tab] = await chrome.tabs.query({ pinned: true, url: 'https://es.wallapop.com/*' });
  if (tab && tab.id !== passTabId) await chrome.storage.local.set({ passTabId: tab.id });
  // You're using it right now: its page keeps the pass fresh, don't reload under you
  if (tab?.active) return;
  try {
    if (tab) {
      const loaded = waitForLoad(tab.id);
      await chrome.tabs.reload(tab.id);
      await loaded;
    } else {
      tab = await chrome.tabs.create({ url: CHAT_URL, active: false, pinned: true });
      await chrome.storage.local.set({ passTabId: tab.id });
      await waitForLoad(tab.id);
    }
    // The page asks Wallapop for the new pass as it starts up
    for (let i = 0; i < 10 && !good(await readPass()); i++) await new Promise(r => setTimeout(r, 1000));
  } catch { /* checked below */ }
  // Still no pass (logged out?): don't reload every minute, try again in half an hour
  if (!good(await readPass())) await chrome.storage.local.set({ renewWaitUntil: Date.now() + 30 * 60_000 });
}

async function readInbox() {
  let pass = await readPass();
  if (!good(pass)) { await renewPass(); pass = await readPass(); }
  if (pass && minutesLeft(pass) > 0) {
    let r = null;
    try { r = await fetch(INBOX_URL, { headers: { Authorization: `Bearer ${pass}` } }); } catch { /* try the tab */ }
    if (r?.ok) return r.json();
  }
  return readInboxInTab();
}

// Fallback: ask from inside an open Wallapop tab, exactly as the web app does
async function readInboxInTab() {
  const [tab] = await chrome.tabs.query({ url: 'https://es.wallapop.com/*' });
  if (!tab) throw new Error('Wallapop didn\'t let it in: check you\'re logged in to Wallapop in this Chrome');
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId: tab.id }, world: 'MAIN', args: [INBOX_URL],
    func: async (url) => {
      const c = document.cookie.split(';').map(s => s.trim()).find(s => s.startsWith('accessToken='));
      const loggedOut = 'Wallapop says you\'re logged out: log in to Wallapop in this Chrome';
      if (!c) return { error: loggedOut };
      const r = await fetch(url, { headers: { Authorization: 'Bearer ' + decodeURIComponent(c.slice('accessToken='.length)) } });
      return r.ok ? { data: await r.json() } : { error: r.status === 401 ? loggedOut : `Wallapop answered HTTP ${r.status}` };
    },
  });
  if (!result?.data) throw new Error(result?.error || 'no answer from the Wallapop tab');
  return result.data;
}

const slim = (c) => ({
  hash: c.hash,
  item: { hash: c.item?.hash, title: c.item?.title, price: c.item?.price?.amount, status: c.item?.status, is_mine: !!c.item?.is_mine, slug: c.item?.slug },
  with_user: { name: c.with_user?.name },
  messages: (c.messages?.messages || []).slice(0, 15).map(m => ({
    id: m.id, from_self: !!m.from_self, text: String(m.text || '').slice(0, 600), timestamp: m.timestamp, type: m.type,
  })),
});

async function syncInbox(key) {
  const data = await readInbox();
  const convs = data.conversations || [];
  const { seen = {} } = await chrome.storage.local.get('seen');
  const mark = (c) => `${c.messages?.messages?.[0]?.id || ''}|${c.item?.status || ''}`;
  const changed = convs.filter(c => c.hash && seen[c.hash] !== mark(c));
  for (let i = 0; i < changed.length; i += 8) {
    const batch = changed.slice(i, i + 8);
    await api('/api/compusam/ext/inbox', key, { method: 'POST', body: JSON.stringify({ conversations: batch.map(slim) }) });
    for (const c of batch) seen[c.hash] = mark(c);
    await chrome.storage.local.set({ seen });
  }
  await chrome.storage.local.set({ inboxAt: Date.now(), inboxChats: convs.length, inboxError: null });
  return changed.length;
}

// ─── The minute tick ─────────────────────────────────────────
async function tick(manual = false) {
  const s = await chrome.storage.local.get(['key', 'enabled', 'dryRun', 'busy', 'lastSentAt', 'busySince', 'inboxError']);
  if (!s.key) return log('Paste your CompuSam key in the extension first.');
  if (!s.enabled && !manual) return;
  // A run that crashed mid-way shouldn't block forever
  if (s.busy && Date.now() - (s.busySince || 0) < 3 * 60_000) return;
  await chrome.storage.local.set({ busy: true, busySince: Date.now(), ...(manual ? { renewWaitUntil: 0 } : {}) });
  try {
    // A problem reading the inbox doesn't switch the extension off: it tries again
    // next minute, and CompuSam tells you once (HQ + Telegram) until it's fixed.
    let inboxError = null;
    try {
      const n = await syncInbox(s.key);
      if (n && manual) await log(`Inbox: handed ${n} updated chat${n === 1 ? '' : 's'} to the team.`);
    } catch (e) {
      inboxError = e.message;
    }
    await chrome.storage.local.set({ inboxError });
    // Check in, so HQ and Telegram know the extension is running (and about any problem)
    try {
      await api('/api/compusam/ext/hello', s.key, { method: 'POST', body: JSON.stringify({ mode: s.dryRun !== false ? 'dry' : 'live', inbox: inboxError, paused: false, version: chrome.runtime.getManifest().version }) });
    } catch (e) {
      return log(`Can't reach CompuSam: ${e.message}`);
    }
    if (inboxError && (manual || inboxError !== s.inboxError)) await log(`Couldn't read your inbox (trying again every minute): ${inboxError}`);
    else if (!inboxError && s.inboxError) await log('Reading your inbox again.');
    if (!manual && Date.now() - (s.lastSentAt || 0) < MIN_GAP_MS) return;
    // Locked screen: nothing is drawn, so Wallapop's chat box never appears. Keep
    // reading the inbox (the team still drafts replies) and send once you're back.
    const idle = await chrome.idle.queryState(AWAY_SECONDS).catch(() => 'active'); // active | idle | locked
    if (idle === 'locked') {
      await chrome.storage.local.set({ lastStatus: 'Waiting: your screen is locked. Messages go out once it’s unlocked.' });
      return null;
    }
    // Wallapop only draws its chat in a window you can see, and while you work your
    // own windows cover the little send window. So: when you've stepped away for a
    // minute, the send window comes to the front (nobody is typing, nothing is in
    // the way). While you're at the computer it opens in the background, and after
    // one that got covered it waits 10 minutes, instead of popping up every minute.
    const away = idle === 'idle';
    const { coveredAt = 0 } = await chrome.storage.local.get('coveredAt');
    if (!manual && !away && Date.now() - coveredAt < COVERED_PAUSE_MS) {
      await chrome.storage.local.set({ lastStatus: 'Waiting: your other windows covered the send window. Messages go out when you leave the computer for a minute.' });
      return null;
    }
    return await sendNext(s, manual, away || manual);
  } finally {
    await chrome.storage.local.set({ busy: false });
  }
}

// ─── 2. Send the next message ────────────────────────────────
async function sendNext(s, manual, inFront = false) {
  const dryRun = s.dryRun !== false;
  let queue;
  try { queue = await api('/api/compusam/ext/queue', s.key, { headers: { 'X-CompuSam-Mode': dryRun ? 'dry' : 'live' } }); }
  catch (e) { return log(`Can't reach CompuSam: ${e.message}`); }
  const job = queue.items?.[0];
  if (!job) {
    const idle = queue.waiting ? `Waiting: ${queue.waiting}.` : 'Nothing to send.';
    await chrome.storage.local.set({ lastStatus: idle });
    if (manual) await log(idle);
    return null;
  }

  // cs_send=1 marks this as CompuSam's send window, so frames.js keeps the chat
  // drawing even if other windows cover it
  const target = new URL(job.openUrl || `https://es.wallapop.com/app/chat?itemId=${encodeURIComponent(job.itemId)}`);
  target.searchParams.set('cs_send', '1');
  const url = target.toString();
  let win = null, result;
  // Keeps Chrome from putting this worker to sleep mid-send (it did, and sends hung)
  const keepAlive = setInterval(() => chrome.runtime.getPlatformInfo().catch(() => {}), 15_000);
  try {
    win = await openSendWindow(url, inFront);
    result = await withTimeout((async () => {
      await waitForLoad(win.tabId);
      const [{ result: r }] = await chrome.scripting.executeScript({ target: { tabId: win.tabId }, func: sendInPage, args: [job.message, dryRun] });
      return r || { ok: false, error: 'no answer from the page' };
    })(), SEND_TIMEOUT_MS, 'gave up after 75 seconds: the chat never finished loading');
  } catch (e) {
    result = { ok: false, error: e.message };
  } finally {
    clearInterval(keepAlive);
  }

  try { await api(`/api/compusam/ext/result/${job.id}`, s.key, { method: 'POST', body: JSON.stringify({ ...result, dryRun: result.ok && dryRun }) }); }
  catch (e) { await log(`Couldn't report back: ${e.message}`); }

  if (result.blocked) await chrome.storage.local.set({ enabled: false });
  if (result.hidden) await chrome.storage.local.set({ coveredAt: Date.now() });
  else if (result.ok) await chrome.storage.local.set({ coveredAt: 0 });
  if (result.ok && !dryRun) await chrome.storage.local.set({ lastSentAt: Date.now() });
  const what = job.kind === 'chat' ? 'reply' : 'offer';
  await log(result.ok
    ? (result.already ? `Already in the chat, not sent again: the ${what} for “${job.title}”.`
      : dryRun ? `Dry run: filled the ${what} for “${job.title}” (not sent). The window is left open for you to check.` : `Sent ${what} for “${job.title}”.`)
    : `Failed for “${job.title}”: ${result.error}${result.blocked ? ' — auto-send paused.' : ''}`);

  // A dry run leaves its window so you can check it; otherwise it always closes
  // (also on failure: a half-loaded chat left open could still send later).
  if (win) {
    if (dryRun && result.ok && !result.already) await chrome.storage.local.set({ sendWindowId: null });
    else { if (result.ok) await new Promise(r => setTimeout(r, 2500)); await closeSendWindow(win.windowId); }
  }
  return result;
}

// Wallapop only draws its chat box on screen, and Chrome doesn't draw background
// tabs, so sending from a hidden tab never found the box (and could hang). Each
// message opens in a small window of its own, in the corner of your Chrome, that
// stays visible without taking your keyboard, and closes again when it's done.
async function openSendWindow(url, inFront = false) {
  let pos = {};
  try {
    const w = await chrome.windows.getLastFocused();
    if (w?.width) pos = { left: Math.max(0, w.left + w.width - 500), top: Math.max(0, w.top + w.height - 760) };
  } catch { /* default position */ }
  const win = await chrome.windows.create({ url, type: 'popup', focused: inFront, width: 480, height: 740, ...pos });
  const tabId = win.tabs?.[0]?.id ?? (await chrome.tabs.query({ windowId: win.id }))[0]?.id;
  await chrome.storage.local.set({ sendWindowId: win.id });
  return { windowId: win.id, tabId };
}

async function closeSendWindow(windowId) {
  await chrome.windows.remove(windowId).catch(() => {});
  await chrome.storage.local.set({ sendWindowId: null });
}

const withTimeout = (p, ms, message) => Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms))]);

async function waitForLoad(tabId) {
  if ((await chrome.tabs.get(tabId).catch(() => null))?.status === 'complete') return;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { chrome.tabs.onUpdated.removeListener(on); reject(new Error('Wallapop took too long to load')); }, PAGE_TIMEOUT_MS);
    const on = (id, info) => {
      if (id === tabId && info.status === 'complete') { clearTimeout(t); chrome.tabs.onUpdated.removeListener(on); resolve(); }
    };
    chrome.tabs.onUpdated.addListener(on);
  });
}

// Runs inside the Wallapop chat page.
async function sendInPage(message, dryRun) {
  const wait = (ms) => new Promise(r => setTimeout(r, ms));
  const blocked = () => !!document.querySelector('iframe[src*="captcha" i], iframe[src*="challenge" i], iframe[title*="captcha" i], [id*="captcha" i]')
    || /verifica que eres humano|verify you are human|unusual activity|actividad inusual/i.test(document.body?.innerText || '');
  if (/\/(login|signin|acceder)/i.test(location.pathname)) return { ok: false, blocked: true, error: 'not logged in to Wallapop in this Chrome' };

  let box = null;
  for (let i = 0; i < 60 && !box; i++) {
    if (blocked()) return { ok: false, blocked: true, error: 'Wallapop is asking for a CAPTCHA / human check' };
    box = document.querySelector('textarea.wallapop-chat-input__textarea');
    if (!box) await wait(500);
  }
  const covered = () => document.visibilityState === 'hidden';
  if (!box) {
    const why = covered() ? ' — the send window was covered by other windows'
      : document.querySelector('wallapop-chat-input') ? ' — the chat loaded but its box never appeared'
      : ' (listing gone, or Wallapop changed its page)';
    return { ok: false, hidden: covered(), error: `chat box not found${why}` };
  }
  if (message.length > 300) return { ok: false, error: 'message longer than 300 characters' };
  // Already in the chat (an earlier attempt got through without reporting back): don't send it twice
  const probe = message.slice(0, 40);
  await wait(800);
  if ((document.body.innerText || '').includes(probe)) return { ok: true, already: true };

  box.focus();
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
  setValue.call(box, message);
  box.dispatchEvent(new Event('input', { bubbles: true }));
  box.dispatchEvent(new Event('change', { bubbles: true }));
  await wait(600);

  // The Send button switches on once Wallapop has redrawn: give it up to 8 seconds
  let send = null;
  for (let i = 0; i < 16; i++) {
    send = document.querySelector('button.wallapop-chat-input__send-button');
    if (send && !send.disabled) break;
    await wait(500);
  }
  if (!send) return { ok: false, error: 'send button not found' };
  if (send.disabled) return { ok: false, hidden: covered(), error: `send button stayed disabled${covered() ? ' — the send window was covered by other windows' : ''}` };
  if (dryRun) return { ok: true, dryRun: true };

  send.click();
  for (let i = 0; i < 24; i++) {
    await wait(500);
    if (blocked()) return { ok: false, blocked: true, error: 'Wallapop asked for a human check after sending' };
    if (!box.value && (document.body.innerText || '').includes(probe)) return { ok: true };
  }
  return { ok: false, error: 'could not confirm the message was sent — check the chat' };
}
