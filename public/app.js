import { updatePeers } from './pairing.js';
import { SendQueue } from './queue.js';
const $ = id => document.getElementById(id);
const pc = location.hostname === '127.0.0.1';
const notice = text => { $('notice').textContent = text; };
const batches = [];
let sending = false, device, groups = new Map(), pickerThread, pickerRecipient;
let session, pickerSession;
let signature, refreshId = 0;
let recipients = new Set();
const available = id => !id || recipients.has(id);
const unavailableMessage = 'Session unavailable. Choose another recipient before sending.';
const changedMessage = 'The sending session changed. Check the recipient and select the file again.';
let read;
try { read = new Set(JSON.parse(localStorage.getItem('voisin-read') || '[]')); }
catch { read = new Set(); }

function sizeText(n) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return n.toLocaleString('en', { maximumFractionDigits: 1 }) + ' ' + units[i];
}
function newId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = [...bytes].map(n => n.toString(16).padStart(2, '0')).join('');
  return hex.replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5');
}
function element(tag, text, cls) {
  const el = document.createElement(tag);
  if (text) el.textContent = text;
  if (cls) el.className = cls;
  return el;
}
function details(title, subtitle) {
  const box = element('div', '', 'details');
  box.append(element('strong', title), element('small', subtitle));
  return box;
}
const countText = n => n + (n === 1 ? ' file' : ' files');
function warnOnExit(event) {
  event.preventDefault();
  event.returnValue = true;
}
const queue = new SendQueue(({ remaining, paused }) => {
  if (remaining) window.addEventListener('beforeunload', warnOnExit);
  else window.removeEventListener('beforeunload', warnOnExit);
  if (!remaining && document.activeElement === $('pause-uploads')) $('choose').focus({ preventScroll: true });
  $('send-controls').hidden = !remaining;
  $('pause-uploads').textContent = paused ? 'Resume uploads' : 'Pause uploads';
  $('send-summary').textContent = !remaining ? '' : countText(remaining) + ' left. ' +
    (paused ? 'Paused after the current block. Keep this tab open. Unfinished transfers expire after 20 minutes.' :
      'Keep this tab open until sending finishes.');
  syncActivity();
});
$('pause-uploads').onclick = () => queue.paused ? queue.resume() : queue.pause();
const mine = file => file.device ? file.device === device : pc && file.source === 'PC';
const source = file => mine(file) ? 'This device' : file.source === 'PC' ? 'Host computer' : 'Paired device';
function actionLabel(control, label) {
  control.title = label;
  control.setAttribute('aria-label', label);
}
function iconAction(tag, symbol, label) {
  const control = element(tag, '', 'exchange-action');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS(svg.namespaceURI, 'use');
  use.setAttribute('href', '#i-' + symbol);
  svg.classList.add('icon');
  svg.setAttribute('aria-hidden', 'true');
  svg.append(use);
  control.append(svg);
  actionLabel(control, label);
  return control;
}
function downloadAction(file) {
  const link = iconAction('a', 'down', 'Download ' + file.name);
  link.href = '/f/' + file.id;
  link.download = file.name;
  return link;
}
function removeAction(files, label) {
  const button = iconAction('button', 'trash', label);
  button.classList.add('danger');
  button.onclick = () => removeFiles(files);
  return button;
}
function configureCleanup(button, files) {
  const downloaded = files.filter(file => file.downloaded);
  button.hidden = !downloaded.length;
  actionLabel(button, 'Remove sent copies (' + downloaded.length + ')');
  button.onclick = () => removeFiles(downloaded);
}
async function removeFiles(files) {
  if (!files.length) return;
  const label = files.length === 1 ? '“' + files[0].name + '”' : countText(files.length);
  if (!confirm('Remove ' + label + ' from Voisin on the host? This removes the shared copy for all devices.')) return;
  let removed = 0;
  try {
    for (const file of files) {
      const res = await fetch('/api/remove/' + file.id, { method: 'POST', headers: { 'X-Voisin': '1' } });
      if (!res.ok) throw new Error((await res.json()).error);
      removed++;
    }
  } catch (error) { alert(error.message); }
  if (removed) notice(countText(removed) + ' removed from Voisin.');
  await refresh().catch(error => notice(error.message));
}
function fileInfo(file, title, caption) {
  const block = details(title, caption);
  if (file.sha256) {
    const proof = element('details', '', 'checksum');
    proof.append(element('summary', 'SHA-256'), element('code', file.sha256));
    block.append(proof);
  }
  return block;
}
function renderThreads() {
  const rows = [];
  for (const [id, files] of groups) {
    const row = element('li', '', 'exchange-row');
    row.id = 'exchange-' + id;
    row.tabIndex = -1;
    const latest = files[0];
    const first = files[files.length - 1];
    const single = files.length === 1;
    const time = new Date(latest.date).toLocaleString('en', { dateStyle: 'short', timeStyle: 'short' });
    const title = single ? first.name : countText(files.length);
    const head = element('div', '', 'exchange-line');
    const box = single ? fileInfo(first, title, [source(latest), sizeText(first.size), time].join(' · ')) : details(title, [source(latest), time].join(' · '));
    const actions = element('div', '', 'exchange-tools');
    const reply = iconAction('button', 'reply', 'Reply with files to ' + first.name);
    const audience = first.recipient || '';
    const mixed = files.some(file => (file.recipient || '') !== audience);
    box.append(element('small', mixed ? 'Different recipients · start a new exchange to reply' :
      !available(audience) ? 'Session ' + audience.slice(0, 8) + ' disconnected · host only' :
      audience ? 'Host + session ' + audience.slice(0, 8) : 'All paired devices'));
    reply.disabled = mixed || !available(audience);
    reply.title = mixed ? 'Choose recipients for a new exchange' :
      !available(audience) ? 'Session disconnected. Start a new exchange.' :
      (audience ? 'Reply to host and session ' + audience.slice(0, 8) : 'Reply to all paired devices');
    reply.setAttribute('aria-label', reply.title);
    reply.onclick = () => choose(id, audience);
    if (single) actions.append(downloadAction(first));
    actions.append(reply);
    if (single && (pc || first.downloaded)) actions.append(removeAction([first], 'Remove ' + first.name));
    if (!single) {
      const zip = iconAction('a', 'archive', 'Download exchange as ZIP: ' + first.name);
      zip.href = '/zip/' + id;
      zip.download = '';
      actions.append(zip);
      const downloaded = files.filter(file => file.downloaded);
      if (downloaded.length) actions.append(removeAction(downloaded, 'Remove sent copies in this exchange (' + downloaded.length + ')'));
    }
    head.append(box, actions);
    row.append(head);
    if (!single) {
      const items = element('ul', '', 'exchange-files');
      for (const file of files) {
        const item = element('li', '', 'exchange-line');
        const tools = element('div', '', 'exchange-tools');
        tools.append(downloadAction(file));
        if (pc || file.downloaded) tools.append(removeAction([file], 'Remove ' + file.name));
        item.append(fileInfo(file, file.name, source(file) + ' · ' + sizeText(file.size)), tools);
        items.append(item);
      }
      row.append(items);
    }
    const fresh = files.filter(f => !mine(f) && !read.has(f.id));
    if (fresh.length) {
      const badge = element('small', countText(fresh.length) + ' received', 'fresh');
      box.append(badge);
      row.addEventListener('click', () => markRead(id), { once: true });
    }
    rows.push(row);
  }
  $('threads').replaceChildren(...rows);
  updateArrival();
  $('count').textContent = groups.size;
  $('empty').hidden = groups.size > 0;
  const allFiles = [...groups.values()].flat();
  $('download-all').hidden = allFiles.length < 2;
  configureCleanup($('clean-all'), allFiles);
}
function markRead(id) {
  for (const file of groups.get(id) || []) read.add(file.id);
  try { localStorage.setItem('voisin-read', JSON.stringify([...read])); } catch {}
  $('exchange-' + id)?.querySelector('.fresh')?.remove();
  updateArrival();
}
function updateArrival() {
  let latestUnread;
  for (const [id, files] of groups) {
    const unread = files.filter(file => !mine(file) && !read.has(file.id));
    if (unread.length) { latestUnread = { id, fresh: unread.length, file: unread[0] }; break; }
  }
  $('arrival').hidden = !latestUnread;
  if (latestUnread) {
    $('arrival-text').textContent = latestUnread.fresh === 1 ? 'File received · ' + latestUnread.file.name : latestUnread.fresh + ' files received';
    $('arrival-open').onclick = () => {
      const row = $('exchange-' + latestUnread.id);
      row.focus({ preventScroll: true });
      row.scrollIntoView({ block: 'center' });
      markRead(latestUnread.id);
    };
  }
}
function syncActivity() {
  const children = ['outgoing', 'incoming', 'downloads', 'errors'].map($);
  $('activity').hidden = !queue.remaining && children.every(el => !el.children.length);
}
function meter(label, loaded, total, done = false) {
  const percent = done ? 100 : total ? Math.min(99, Math.floor(100 * loaded / total)) : 0;
  const wrap = element('div', '', 'meter'), title = element('div');
  title.append(element('b', label), element('span', percent + '%'));
  const progress = element('progress');
  progress.max = 100; progress.value = percent;
  progress.setAttribute('aria-label', label);
  wrap.append(title, progress);
  return wrap;
}
function showPairing() {
  session = undefined;
  updatePeers({ onPC: false });
  $('room').hidden = true; $('pairing').hidden = false; $('connection').textContent = 'Local file sharing';
}
function interrupted() {
  $('connection').textContent = 'Connection interrupted';
  updatePeers({ onPC: pc, discovery: 'paused' });
  if (!pc) return;
  $('invite').hidden = true;
  $('digits').textContent = ''; $('qr').removeAttribute('src'); $('address').textContent = '';
  $('network').hidden = false;
  $('network-message').textContent = 'Waiting for Voisin to reconnect…';
}
async function pair(code = '') {
  const res = await fetch('/api/pair', { method: 'POST', headers: { 'X-Voisin': '1', 'X-Voisin-Code': code } });
  if (!res.ok) throw new Error((await res.json()).error);
  $('pin').value = ''; notice(''); await refresh();
}
let sessionsSignature;
function updateSendButton() {
  const unavailable = !available($('recipient').value);
  $('choose').disabled = unavailable;
  $('recipient-warning').hidden = !unavailable;
}
$('recipient').onchange = updateSendButton;
function updateAudience(data) {
  session = data.sessionId;
  const selector = $('recipient');
  const ids = data.onPC ? data.guests : [data.sessionId];
  const next = JSON.stringify([data.sessionId, ids]);
  if (next === sessionsSignature) return;
  sessionsSignature = next;
  recipients = new Set(ids);
  const previous = selector.value;
  selector.replaceChildren(new Option('All paired devices', ''));
  $('my-session').textContent = data.onPC ? 'Guest sessions' : 'Your session: ' + data.sessionId.slice(0, 8);
  $('guests').replaceChildren();
  for (const id of ids) {
    const short = id.slice(0, 8);
    selector.add(new Option(data.onPC ? 'Host + session ' + short : 'Only this session and the host', id));
    if (!data.onPC) continue;
    const disconnect = element('button', 'Disconnect ' + short);
    disconnect.type = 'button';
    disconnect.onclick = async () => {
      try {
        const response = await fetch('/api/disconnect/' + id, { method: 'POST', headers: { 'X-Voisin': '1' } });
        if (!response.ok) throw new Error();
        await refresh();
      } catch { notice('Disconnect not confirmed. Check the current sessions.'); }
    };
    $('guests').append(disconnect);
  }
  // Never silently widen a selection when a device disconnects.
  if (!available(previous)) {
    const option = new Option('Session unavailable', previous);
    option.disabled = true;
    selector.add(option);
  }
  selector.value = previous;
  updateSendButton();
}

async function refresh() {
  const id = ++refreshId;
  const res = await fetch('/api/state', { signal: AbortSignal.timeout(10_000) });
  if (id !== refreshId) return;
  if (res.status === 401) {
    if (pc) return pair();
    if (!$('room').hidden) notice('Your session expired. Enter the current pairing code.');
    return showPairing();
  }
  if (!res.ok) throw new Error('Sharing is unavailable.');
  const data = await res.json();
  if (id !== refreshId) return;
  updatePeers(data);
  updateAudience(data);
  $('pairing').hidden = true; $('room').hidden = false;
  $('stop').hidden = !data.onPC;
  $('retention-option').hidden = !data.onPC || typeof data.clearOnExit !== 'boolean';
  if (!$('clear-on-exit').disabled) $('clear-on-exit').checked = Boolean(data.clearOnExit);
  $('retention').hidden = !data.clearOnExit;
  $('cleanup-warning').hidden = !data.cleanupWarning;
  $('connection').textContent = data.onPC ? 'Host computer' : 'Paired device';
  $('invite').hidden = !data.invitation?.url;
  $('network').hidden = !data.onPC || !$('invite').hidden;
  $('guest').hidden = data.onPC;
  $('side-title').textContent = data.onPC ? 'Pair a device' : 'Connected device';
  $('network-message').textContent = data.networkMessage || '';
  if (data.invitation?.url) {
    $('digits').textContent = data.invitation.code.replace(/(.{4})(.{4})/, '$1 $2');
    $('address').textContent = data.invitation.url;
    const minutes = Math.max(1, Math.ceil(data.invitation.secondsLeft / 60));
    $('validity').textContent = 'New code in ' + minutes + (minutes === 1 ? ' minute.' : ' minutes.');
    if ($('qr').getAttribute('src') !== data.invitation.qr) $('qr').src = data.invitation.qr;
  } else { $('digits').textContent = ''; $('qr').removeAttribute('src'); $('address').textContent = ''; }
  $('incoming').replaceChildren(...(data.uploads || []).map(u => meter('Receiving · ' + u.name, u.loaded, u.size)));
  syncActivity();
  const next = JSON.stringify([data.device, sessionsSignature, data.files]);
  if (signature === next) return;
  signature = next; device = data.device; groups = new Map();
  if (data.clearOnExit && read.size) {
    const shared = new Set(data.files.map(file => file.id));
    for (const id of read) if (!shared.has(id)) read.delete(id);
    try { localStorage.setItem('voisin-read', JSON.stringify([...read])); } catch {}
  }
  for (const file of data.files) {
    const key = file.exchange || file.id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(file);
  }
  renderThreads();
}
function enqueue(files, exchange = newId(), recipient = $('recipient').value, selected = session) {
  if (!files.length) return;
  if (!selected || selected !== session) return notice(changedMessage);
  if (!available(recipient)) return notice(unavailableMessage);
  return runBatch(files.map(file => ({ file, exchange, recipient, session: selected })));
}

function reportFailure(job, error) {
  const row = element('li', job.file.name + ' · ' + error.message);
  if (error.retry) {
    const resume = element('button', 'Resume sending');
    resume.type = 'button';
    resume.onclick = () => { row.remove(); runBatch([job]); };
    row.append(resume);
  }
  const dismiss = element('button', 'Dismiss');
  dismiss.type = 'button';
  dismiss.onclick = () => { row.remove(); syncActivity(); };
  row.append(dismiss);
  $('errors').append(row);
  syncActivity();
}

async function runBatch(batch) {
  batches.push(batch);
  queue.add(batch.length);
  if (sending) return;
  sending = true;
  try {
    while (batches.length) {
      const jobs = batches.shift();
      const total = jobs.reduce((n, job) => n + job.file.size, 0);
      let loaded = 0, success = 0;
      for (const job of jobs) {
        const { file } = job;
        const update = (bytes, verifying) => {
          const label = verifying ? 'Sending and verifying · ' : 'Sending · ';
          $('outgoing').replaceChildren(meter(label + file.name, loaded + bytes, total));
          syncActivity();
        };
        update(job.offset || 0);
        const ready = async () => {
          await queue.ready();
          if (job.session !== session) throw new Error(changedMessage);
          if (!available(job.recipient)) throw new Error(unavailableMessage);
        };
        try {
          await ready();
          const { upload } = await import('./upload.js');
          await upload(job, update, ready);
          success++;
          loaded += file.size;
        } catch (error) { reportFailure(job, error); }
        finally { queue.finish(); }
      }
      $('outgoing').replaceChildren(meter(countText(success) + ' verified on host', loaded, total, success === jobs.length));
      syncActivity();
      await refresh().catch(error => notice(error.message));
    }
  } finally { sending = false; }
}

function choose(id, recipient = $('recipient').value) {
  pickerThread = id;
  pickerRecipient = recipient;
  pickerSession = session;
  $('picker').click();
}
$('choose').onclick = () => choose();
$('picker').onchange = e => { enqueue([...e.target.files], pickerThread, pickerRecipient, pickerSession); e.target.value = ''; };
const dropZone = $('drop');
const dropHint = $('drop-hint');
const idleHint = dropHint.textContent;
let dragDepth = 0;
const hasFiles = event => Array.from(event.dataTransfer?.types || []).includes('Files');

function resetDropZone() {
  dragDepth = 0;
  dropZone.classList.remove('drag');
  if (dropHint.textContent !== idleHint) dropHint.textContent = idleHint;
}
function showDropTarget(event) {
  if (!hasFiles(event)) return;
  event.preventDefault();
  if ($('choose').disabled) {
    event.dataTransfer.dropEffect = 'none';
    return resetDropZone();
  }
  event.dataTransfer.dropEffect = 'copy';
  dragDepth = Math.max(1, dragDepth);
  dropZone.classList.add('drag');
  const count = Array.from(event.dataTransfer.items).filter(item => item.kind === 'file').length;
  const hint = count ? 'Release to send ' + countText(count) + '.' : 'Release to start the transfer.';
  if (dropHint.textContent !== hint) dropHint.textContent = hint;
}
dropZone.addEventListener('dragenter', event => {
  if (hasFiles(event)) { dragDepth++; showDropTarget(event); }
});
dropZone.addEventListener('dragover', showDropTarget);
dropZone.addEventListener('dragleave', event => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth && !dropZone.contains(event.relatedTarget)) resetDropZone();
});
dropZone.addEventListener('drop', event => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  const files = Array.from(event.dataTransfer.files);
  resetDropZone();
  enqueue(files);
});
// A missed target should leave the exchange open instead of navigating to the local file.
window.addEventListener('dragover', event => {
  if (!hasFiles(event) || dropZone.contains(event.target)) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'none';
  if (dropZone.classList.contains('drag')) resetDropZone();
});
window.addEventListener('drop', event => {
  if (hasFiles(event)) event.preventDefault();
  resetDropZone();
});
window.addEventListener('dragend', resetDropZone);
window.addEventListener('blur', resetDropZone);
document.addEventListener('click', event => {
  const link = event.target.closest('a[download]');
  if (!link || link.getAttribute('aria-disabled') === 'true') return;
  const id = newId(), url = new URL(link.href);
  url.searchParams.set('job', id); link.href = url.href;
  const row = element('div'); $('downloads').prepend(row);
  const title = url.pathname.startsWith('/zip/') ? 'ZIP archive' : link.download;
  const paint = (text, loaded, total, done) => {
    row.replaceChildren(meter(text, loaded, total, done)); syncActivity();
  };
  paint('Downloading · ' + title, 0, 0);
  const start = Date.now();
  async function poll() {
    try {
      const res = await fetch('/api/download/' + id);
      if (res.status === 404 && Date.now() - start < 15000) return setTimeout(poll, 350);
      if (!res.ok) throw new Error();
      const job = await res.json();
      if (job.state === 'error') throw new Error();
      if (job.state === 'partial') {
        row.replaceChildren(element('p', 'Partial download · Check the complete file before removing it.'));
        return;
      }
      const done = job.state === 'done';
      paint((done ? 'Sent · check the saved file on your device · ' : 'Downloading · ') + title, job.loaded, job.total, done);
      if (!done) return setTimeout(poll, 350);
      setTimeout(() => { row.remove(); syncActivity(); }, 15000);
    } catch { row.replaceChildren(element('p', 'Download interrupted · ' + title)); syncActivity(); }
  }
  setTimeout(poll, 200);
});
$('clear-on-exit').onchange = async event => {
  const input = event.currentTarget;
  const enabled = input.checked;
  if (enabled && !confirm('Delete all shared copies each time Voisin stops? Save any files you need elsewhere first.')) {
    input.checked = false;
    return;
  }
  input.disabled = true;
  try {
    const res = await fetch('/api/settings/clear-on-exit', {
      method: 'POST', headers: { 'X-Voisin': '1', 'X-Voisin-Clear-On-Exit': enabled ? '1' : '0' }
    });
    if (!res.ok) throw new Error();
    ++refreshId;
    $('retention').hidden = !enabled;
    notice(enabled ? 'Shared copies will be cleared when Voisin stops.' : 'Shared copies will be kept across restarts.');
  } catch {
    input.checked = !enabled;
    notice('Could not save your storage setting. Try again.');
  } finally { input.disabled = false; }
};
$('stop').onclick = async () => {
  const prompt = $('retention').hidden ? 'Stop sharing on this computer?' :
    'Stop sharing and delete all shared copies? Original files and downloads saved elsewhere will stay.';
  if (!confirm(prompt)) return;
  try {
    const res = await fetch('/api/stop', { method: 'POST', headers: { 'X-Voisin': '1' } });
    if (!res.ok) throw new Error();
    ++refreshId; $('room').hidden = true; $('connection').textContent = 'Offline';
    updatePeers({ onPC: false });
    notice('Sharing stopped. Use the Voisin menu to turn it back on.');
  } catch { notice('Could not stop sharing.'); }
};
document.querySelector('form').onsubmit = event => {
  event.preventDefault(); pair($('pin').value).catch(error => notice(error.message));
};
let waitingForHost = false;
const code = location.hash.slice(1);
if (code) history.replaceState(null, '', location.pathname);
try {
  if (!pc && /^join=[a-f0-9]{64}$/.test(code)) {
    const response = await fetch('/api/desktop/join', { method: 'POST', headers: { 'X-Voisin': '1', 'X-Voisin-Ticket': code.slice(5) } });
    if (!response.ok) throw new Error((await response.json()).error);
    await refresh();
  } else if (!pc && /^\d{8}$/.test(code)) await pair(code);
  else await refresh();
}
catch (error) {
  if (pc) { waitingForHost = true; interrupted(); }
  else { showPairing(); notice(error.message); }
}
async function tick() {
  if (!document.hidden && (waitingForHost || !$('room').hidden)) {
    try { await refresh(); waitingForHost = false; } catch { interrupted(); }
  }
  setTimeout(tick, 1200);
}
setTimeout(tick, 1200);
