const $ = (id) => document.getElementById(id);

async function render() {
  const s = await chrome.storage.local.get(['key', 'enabled', 'dryRun', 'history', 'inboxAt', 'inboxChats', 'inboxError']);
  if (document.activeElement !== $('key')) $('key').value = s.key || '';
  $('enabled').checked = !!s.enabled;
  $('dryRun').checked = s.dryRun !== false;
  $('note').innerHTML = !s.key ? '<span class="warn">Paste your key to connect.</span>'
    : s.enabled ? (s.dryRun !== false ? 'On — dry run: messages are filled in, not sent.' : '<span class="warn">On — messages are sent for real.</span>')
    : 'Off.';
  const t = (ms) => new Date(ms).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
  $('inbox').textContent = s.inboxError ? `Inbox: ${s.inboxError}`
    : s.inboxAt ? `Inbox read at ${t(s.inboxAt)} (${s.inboxChats} latest chats).` : 'Inbox not read yet.';
  $('history').innerHTML = (s.history || []).map(h =>
    `<li>${new Date(h.at).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' })} — ${h.text.replace(/</g, '&lt;')}</li>`).join('') || '<li>Nothing yet.</li>';
}

$('save').addEventListener('click', async () => {
  await chrome.storage.local.set({ key: $('key').value.trim(), enabled: $('enabled').checked, dryRun: $('dryRun').checked });
  render();
});
$('run').addEventListener('click', async () => {
  await chrome.storage.local.set({ key: $('key').value.trim(), dryRun: $('dryRun').checked });
  $('note').textContent = 'Checking for messages…';
  await chrome.runtime.sendMessage({ type: 'run-now' });
  render();
});
chrome.storage.onChanged.addListener(render);
render();
