import { updatePeers } from './pairing.js';
const $ = id => document.getElementById(id);
const pc = location.hostname === '127.0.0.1';
const notice = text => { $('notice').textContent = text; };
const batches = [];
let sending = false, device, groups = new Map(), currentThread, pickerThread;
let signature, refreshId = 0;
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
const mine = file => file.device ? file.device === device : pc && file.source === 'PC';
const source = file => mine(file) ? 'This device' : file.source === 'PC' ? 'Host computer' : 'Paired device';
function openThread(id) {
  currentThread = id;
  renderDialog();
  renderThreads();
  if (!$('exchange').open) $('exchange').showModal();
}
function renderDialog() {
  const files = groups.get(currentThread);
  if (!files) { if ($('exchange').open) $('exchange').close(); return; }
  let changed = false;
  const rows = files.map(file => {
    if (!read.has(file.id)) { read.add(file.id); changed = true; }
    const row = element('li');
    const link = element('a', 'Download', 'download');
    link.href = '/f/' + file.id;
    link.download = file.name;
    link.setAttribute('aria-label', 'Download ' + file.name);
    row.append(details(file.name, source(file) + ' · ' + sizeText(file.size)), link);
    if (pc || file.downloaded) {
      const remove = element('button', 'Remove', 'remove');
      remove.setAttribute('aria-label', 'Remove ' + file.name);
      remove.onclick = () => removeFiles([file]);
      row.append(remove);
    }
    return row;
  });
  if (changed) { try { localStorage.setItem('voisin-read', JSON.stringify([...read])); } catch {} }
  $('files').replaceChildren(...rows);
  $('thread-summary').textContent = countText(files.length) + ' · ' + sizeText(files.reduce((n, f) => n + f.size, 0));
  $('thread-download').href = '/zip/' + currentThread;
  configureCleanup($('clean-exchange'), files);
}
function configureCleanup(button, files) {
  const downloaded = files.filter(file => file.downloaded);
  button.hidden = !downloaded.length;
  button.textContent = 'Remove downloaded (' + downloaded.length + ')';
  button.onclick = () => removeFiles(downloaded);
}
async function removeFiles(files) {
  const subject = files.length === 1 ? '“' + files[0].name + '”' : countText(files.length);
  if (!confirm('Remove ' + subject + ' from Voisin for everyone? Copies saved on your devices are kept.')) return;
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
function renderThreads() {
  const rows = [];
  let latestUnread;
  for (const [id, files] of groups) {
    const row = element('li');
    const fresh = files.filter(f => !mine(f) && !read.has(f.id)).length;
    if (fresh && !latestUnread) latestUnread = { id, fresh, file: files.find(f => !mine(f) && !read.has(f.id)) };
    const latest = files[0];
    const time = new Date(latest.date).toLocaleString('en', { dateStyle: 'short', timeStyle: 'short' });
    const text = fresh ? countText(fresh) + ' received' : source(latest);
    const box = details(files[files.length - 1].name, [text, countText(files.length), time].join(' · '));
    if (fresh) box.lastChild.className = 'fresh';
    const button = element('button', 'Open exchange', 'open');
    button.onclick = () => openThread(id);
    row.append(box, button); rows.push(row);
  }
  $('threads').replaceChildren(...rows);
  $('arrival').hidden = !latestUnread;
  if (latestUnread) {
    $('arrival-text').textContent = latestUnread.fresh === 1 ? 'File received · ' + latestUnread.file.name : latestUnread.fresh + ' files received';
    $('arrival-open').onclick = () => openThread(latestUnread.id);
  }
  $('count').textContent = groups.size;
  $('empty').hidden = groups.size > 0;
  $('download-all').setAttribute('aria-disabled', String(!groups.size));
  $('download-all').tabIndex = groups.size ? 0 : -1;
  configureCleanup($('clean-all'), [...groups.values()].flat());
}
function syncActivity() {
  const children = ['outgoing', 'incoming', 'downloads', 'errors'].map($);
  $('activity').hidden = children.every(el => !el.children.length);
  $('dialog-activity').replaceChildren(...children.flatMap(el => [...el.children].map(node => node.cloneNode(true))));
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
  updatePeers({ onPC: false });
  if ($('exchange').open) $('exchange').close();
  $('room').hidden = true; $('pairing').hidden = false; $('connection').textContent = 'Local file sharing';
}
async function pair(code = '') {
  const res = await fetch('/api/pair', { method: 'POST', headers: { 'X-Voisin': '1', 'X-Voisin-Code': code } });
  if (!res.ok) throw new Error((await res.json()).error);
  $('pin').value = ''; notice(''); await refresh();
}
async function refresh() {
  const id = ++refreshId;
  const res = await fetch('/api/state');
  if (id !== refreshId) return;
  if (res.status === 401) return pc ? pair() : showPairing();
  if (!res.ok) throw new Error('Sharing is unavailable.');
  const data = await res.json();
  if (id !== refreshId) return;
  updatePeers(data);
  $('pairing').hidden = true; $('room').hidden = false;
  $('stop').hidden = !data.onPC;
  $('connection').textContent = data.onPC ? 'Host computer' : 'Paired device';
  $('invite').hidden = !data.invitation?.url;
  $('network').hidden = !data.onPC || !$('invite').hidden;
  $('guest').hidden = data.onPC;
  $('side-title').textContent = data.onPC ? 'Pair a device' : 'Connected device';
  $('network-message').textContent = data.networkMessage || '';
  if (data.invitation?.url) {
    $('digits').textContent = data.invitation.code.replace(/(.{4})(.{4})/, '$1 $2');
    $('address').textContent = data.invitation.url;
    if ($('qr').getAttribute('src') !== data.invitation.qr) $('qr').src = data.invitation.qr;
  } else { $('digits').textContent = ''; $('qr').removeAttribute('src'); $('address').textContent = ''; }
  $('incoming').replaceChildren(...(data.uploads || []).map(u => meter('Receiving · ' + u.name, u.loaded, u.size)));
  syncActivity();
  const next = JSON.stringify([data.device, data.files]);
  if (signature === next) return;
  signature = next; device = data.device; groups = new Map();
  for (const file of data.files) {
    const key = file.exchange || file.id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(file);
  }
  if ($('exchange').open) renderDialog();
  renderThreads();
}
function upload(file, exchange, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/files');
    xhr.setRequestHeader('X-Voisin', '1');
    xhr.setRequestHeader('X-Voisin-Name', encodeURIComponent(file.name));
    xhr.setRequestHeader('X-Voisin-Exchange', exchange);
    xhr.upload.onprogress = e => onProgress(e.loaded);
    xhr.onerror = () => reject(new Error('Connection interrupted.'));
    xhr.onload = () => xhr.status === 200 ? resolve() : reject(new Error(xhr.response?.error || 'Upload interrupted.'));
    xhr.responseType = 'json'; xhr.send(file);
  });
}
async function enqueue(files, exchange = newId()) {
  if (!files.length) return;
  batches.push({ files, exchange });
  if (sending) return;
  sending = true; $('errors').replaceChildren();
  try {
    while (batches.length) {
      const batch = batches.shift();
      const total = batch.files.reduce((n, f) => n + f.size, 0);
      let loaded = 0, success = 0;
      for (const file of batch.files) {
        const update = bytes => {
          $('outgoing').replaceChildren(meter('Sending · ' + file.name, loaded + bytes, total)); syncActivity();
        };
        update(0);
        try { await upload(file, batch.exchange, update); success++; loaded += file.size; }
        catch (error) { $('errors').append(element('li', file.name + ' · ' + error.message)); }
      }
      $('outgoing').replaceChildren(meter(countText(success) + ' sent', loaded, total, success === batch.files.length));
      syncActivity();
      await refresh().catch(error => notice(error.message));
    }
  } finally { sending = false; }
}
function choose(id) { pickerThread = id; $('picker').click(); }
$('choose').onclick = () => choose();
$('reply').onclick = () => choose(currentThread);
$('close').onclick = () => $('exchange').close();
$('exchange').onclose = () => { currentThread = undefined; };
$('picker').onchange = e => { enqueue([...e.target.files], pickerThread); e.target.value = ''; };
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
      const done = job.state === 'done';
      paint((done ? 'Delivered to browser · ' : 'Downloading · ') + title, job.loaded, job.total, done);
      if (!done) return setTimeout(poll, 350);
      setTimeout(() => { row.remove(); syncActivity(); }, 15000);
    } catch { row.replaceChildren(element('p', 'Download interrupted · ' + title)); syncActivity(); }
  }
  setTimeout(poll, 200);
});
$('stop').onclick = async () => {
  if (!confirm('Stop sharing on this computer?')) return;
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
catch (error) { showPairing(); notice(error.message); }
async function tick() {
  if (!document.hidden && !$('room').hidden) {
    try { await refresh(); } catch { $('connection').textContent = 'Connection interrupted'; updatePeers({ onPC: pc, discovery: 'paused' }); }
  }
  setTimeout(tick, 1200);
}
setTimeout(tick, 1200);
