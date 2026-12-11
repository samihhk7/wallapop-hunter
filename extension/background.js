// CompuSam Auto-send — background worker.
//
// Every minute: ask CompuSam for the next message you approved with "Auto-send",
// open that seller's chat on es.wallapop.com in a background tab (your own
// logged-in session), put the message in the chat box and press Send — or, in
// dry-run mode, fill it in without sending — then report the result.
//
// Deliberately plain: one message at a time with a gap between them, nothing out
// during quiet hours or past your daily limit (the server enforces both), and it
// stops itself if Wallapop shows a CAPTCHA, a login page or anything unexpected.

const API = 'https://wallapop-hunter-api-production.up.railway.app';
const MIN_GAP_MS = 90_000;        // at least 90 s between two messages
const PAGE_TIMEOUT_MS = 45_000;

chrome.runtime.onInstalled.addListener(async () => {
  const s = await chrome.storage.local.get(['dryRun', 'enabled']);
  await chrome.storage.local.set({ dryRun: s.dryRun ?? true, enabled: s.enabled ?? false, busy: false });
  chrome.alarms.create('tick', { periodInMinutes: 1 });
});
chrome.runtime.onStartup.addListener(() => {
  chrome.storage.local.set({ busy: false });
  chrome.alarms.create('tick', { periodInMinutes: 1 });
});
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

async function tick(manual = false) {
  const s = await chrome.storage.local.get(['key', 'enabled', 'dryRun', 'busy', 'lastSentAt', 'busySince']);
  if (!s.key) return log('Paste your CompuSam key in the extension first.');
  if (!s.enabled && !manual) return;
  // A run that crashed mid-way shouldn't block forever
  if (s.busy && Date.now() - (s.busySince || 0) < 3 * 60_000) return;
  if (!manual && Date.now() - (s.lastSentAt || 0) < MIN_GAP_MS) return;

  let queue;
  try { queue = await api('/api/compusam/ext/queue', s.key); }
  catch (e) { return log(`Can't reach CompuSam: ${e.message}`); }
  const job = queue.items?.[0];
  if (!job) return log(queue.waiting ? `Waiting: ${queue.waiting}.` : 'Nothing to send.');

  await chrome.storage.local.set({ busy: true, busySince: Date.now() });
  const dryRun = s.dryRun !== false;
  let tab, result;
  try {
    tab = await chrome.tabs.create({ url: `https://es.wallapop.com/app/chat?itemId=${encodeURIComponent(job.itemId)}`, active: false });
    await waitForLoad(tab.id);
    const [{ result: r }] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: sendInPage, args: [job.message, dryRun] });
    result = r || { ok: false, error: 'no answer from the page' };
  } catch (e) {
    result = { ok: false, error: e.message };
  }

  try { await api(`/api/compusam/ext/result/${job.id}`, s.key, { method: 'POST', body: JSON.stringify({ ...result, dryRun: result.ok && dryRun }) }); }
  catch (e) { await log(`Couldn't report back: ${e.message}`); }

  if (result.blocked) await chrome.storage.local.set({ enabled: false });
  await chrome.storage.local.set({ busy: false, ...(result.ok && !dryRun ? { lastSentAt: Date.now() } : {}) });
  await log(result.ok
    ? (dryRun ? `Dry run: filled the message for “${job.title}” (not sent). The tab is left open for you to check.` : `Sent to “${job.title}”.`)
    : `Failed for “${job.title}”: ${result.error}${result.blocked ? ' — auto-send paused.' : ''}`);

  // Dry run leaves the tab so you can see it; a real send closes it
  if (tab?.id && result.ok && !dryRun) setTimeout(() => chrome.tabs.remove(tab.id).catch(() => {}), 4000);
  return result;
}

function waitForLoad(tabId) {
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
  for (let i = 0; i < 40 && !box; i++) {
    if (blocked()) return { ok: false, blocked: true, error: 'Wallapop is asking for a CAPTCHA / human check' };
    box = document.querySelector('textarea.wallapop-chat-input__textarea');
    if (!box) await wait(500);
  }
  if (!box) return { ok: false, error: 'chat box not found (listing gone, or Wallapop changed its page)' };
  if (message.length > 300) return { ok: false, error: 'message longer than Wallapop allows (300)' };

  box.focus();
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
  setValue.call(box, message);
  box.dispatchEvent(new Event('input', { bubbles: true }));
  box.dispatchEvent(new Event('change', { bubbles: true }));
  await wait(600);

  const send = document.querySelector('button.wallapop-chat-input__send-button');
  if (!send) return { ok: false, error: 'send button not found' };
  if (send.disabled) return { ok: false, error: 'send button stayed disabled' };
  if (dryRun) return { ok: true, dryRun: true };

  send.click();
  const probe = message.slice(0, 40);
  for (let i = 0; i < 24; i++) {
    await wait(500);
    if (blocked()) return { ok: false, blocked: true, error: 'Wallapop asked for a human check after sending' };
    if (!box.value && (document.body.innerText || '').includes(probe)) return { ok: true };
  }
  return { ok: false, error: 'could not confirm the message was sent — check the chat' };
}
