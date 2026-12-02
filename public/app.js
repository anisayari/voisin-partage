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
  const units = ['o', 'Kio', 'Mio', 'Gio', 'Tio'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return n.toLocaleString('fr-FR', { maximumFractionDigits: 1 }) + ' ' + units[i];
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
const countText = n => n + (n === 1 ? ' fichier' : ' fichiers');
const mine = file => file.device ? file.device === device : pc && file.source === 'PC';
const source = file => mine(file) ? 'Cet appareil' : file.source === 'PC' ? 'Ordinateur hôte' : 'Appareil associé';
function openThread(id) {
  currentThread = id;
  renderDialog();
  renderThreads();
  if (!$('exchange').open) $('exchange').showModal();
}
function renderDialog() {
  const files = groups.get(currentThread);
  if (!files) return;
  let changed = false;
  const rows = files.map(file => {
    if (!read.has(file.id)) { read.add(file.id); changed = true; }
    const row = element('li');
    const link = element('a', 'Télécharger', 'download');
    link.href = '/f/' + file.id;
    link.download = file.name;
    link.setAttribute('aria-label', 'Télécharger ' + file.name);
    row.append(details(file.name, source(file) + ' · ' + sizeText(file.size)), link);
    return row;
  });
  if (changed) { try { localStorage.setItem('voisin-read', JSON.stringify([...read])); } catch {} }
  $('files').replaceChildren(...rows);
  $('thread-summary').textContent = countText(files.length) + ' · ' + sizeText(files.reduce((n, f) => n + f.size, 0));
  $('thread-download').href = '/zip/' + currentThread;
}
function renderThreads() {
  const rows = [];
  let latestUnread;
  for (const [id, files] of groups) {
    const row = element('li');
    const fresh = files.filter(f => !mine(f) && !read.has(f.id)).length;
    if (fresh && !latestUnread) latestUnread = { id, fresh, file: files.find(f => !mine(f) && !read.has(f.id)) };
    const latest = files[0];
    const time = new Date(latest.date).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' });
    const text = fresh ? countText(fresh) + (fresh === 1 ? ' reçu' : ' reçus') : source(latest);
    const box = details(files[files.length - 1].name, [text, countText(files.length), time].join(' · '));
    if (fresh) box.lastChild.className = 'fresh';
    const button = element('button', 'Ouvrir l’échange', 'open');
    button.onclick = () => openThread(id);
    row.append(box, button); rows.push(row);
  }
  $('threads').replaceChildren(...rows);
  $('arrival').hidden = !latestUnread;
  if (latestUnread) {
    $('arrival-text').textContent = latestUnread.fresh === 1 ? 'Fichier reçu · ' + latestUnread.file.name : latestUnread.fresh + ' fichiers reçus';
    $('arrival-open').onclick = () => openThread(latestUnread.id);
  }
  $('count').textContent = groups.size;
  $('empty').hidden = groups.size > 0;
  $('download-all').setAttribute('aria-disabled', String(!groups.size));
  $('download-all').tabIndex = groups.size ? 0 : -1;
}
function syncActivity() {
  const children = ['outgoing', 'incoming', 'downloads', 'errors'].map($);
  $('activity').hidden = children.every(el => !el.children.length);
  $('dialog-activity').replaceChildren(...children.flatMap(el => [...el.children].map(node => node.cloneNode(true))));
}
function meter(label, loaded, total, done = false) {
  const percent = done ? 100 : total ? Math.min(99, Math.floor(100 * loaded / total)) : 0;
  const wrap = element('div', '', 'meter'), title = element('div');
  title.append(element('b', label), element('span', percent + ' %'));
  const progress = element('progress');
  progress.max = 100; progress.value = percent;
  progress.setAttribute('aria-label', label);
  wrap.append(title, progress);
  return wrap;
}
function showPairing() {
  if ($('exchange').open) $('exchange').close();
  $('room').hidden = true; $('pairing').hidden = false; $('connection').textContent = 'Partage local';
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
  if (!res.ok) throw new Error('Partage indisponible.');
  const data = await res.json();
  if (id !== refreshId) return;
  $('pairing').hidden = true; $('room').hidden = false;
  $('stop').hidden = !data.onPC;
  $('connection').textContent = data.onPC ? 'Ordinateur hôte' : 'Appareil associé';
  $('invite').hidden = !data.invitation?.url;
  $('network').hidden = !data.onPC || !$('invite').hidden;
  $('guest').hidden = data.onPC;
  $('side-title').textContent = data.onPC ? 'Associer un appareil' : 'Appareil connecté';
  $('network-message').textContent = data.networkMessage || '';
  if (data.invitation?.url) {
    $('digits').textContent = data.invitation.code.replace(/(.{4})(.{4})/, '$1 $2');
    $('address').textContent = data.invitation.url;
    if ($('qr').getAttribute('src') !== data.invitation.qr) $('qr').src = data.invitation.qr;
  } else { $('digits').textContent = ''; $('qr').removeAttribute('src'); $('address').textContent = ''; }
  $('incoming').replaceChildren(...(data.uploads || []).map(u => meter('Réception · ' + u.name, u.loaded, u.size)));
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
    xhr.onerror = () => reject(new Error('Connexion interrompue.'));
    xhr.onload = () => xhr.status === 200 ? resolve() : reject(new Error(xhr.response?.error || 'Envoi interrompu.'));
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
          $('outgoing').replaceChildren(meter('Envoi · ' + file.name, loaded + bytes, total)); syncActivity();
        };
        update(0);
        try { await upload(file, batch.exchange, update); success++; loaded += file.size; }
        catch (error) { $('errors').append(element('li', file.name + ' · ' + error.message)); }
      }
      $('outgoing').replaceChildren(meter(countText(success) + (success === 1 ? ' envoyé' : ' envoyés'), loaded, total, success === batch.files.length));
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
for (const type of ['dragenter', 'dragover', 'dragleave', 'drop']) {
  $('drop').addEventListener(type, event => {
    event.preventDefault();
    $('drop').classList.toggle('drag', type === 'dragenter' || type === 'dragover');
    if (type === 'drop') enqueue([...event.dataTransfer.files]);
  });
}
document.addEventListener('click', event => {
  const link = event.target.closest('a[download]');
  if (!link || link.getAttribute('aria-disabled') === 'true') return;
  const id = newId(), url = new URL(link.href);
  url.searchParams.set('job', id); link.href = url.href;
  const row = element('div'); $('downloads').prepend(row);
  const title = url.pathname.startsWith('/zip/') ? 'Archive ZIP' : link.download;
  const paint = (text, loaded, total, done) => {
    row.replaceChildren(meter(text, loaded, total, done)); syncActivity();
  };
  paint('Téléchargement · ' + title, 0, 0);
  const start = Date.now();
  async function poll() {
    try {
      const res = await fetch('/api/download/' + id);
      if (res.status === 404 && Date.now() - start < 15000) return setTimeout(poll, 350);
      if (!res.ok) throw new Error();
      const job = await res.json();
      if (job.state === 'error') throw new Error();
      const done = job.state === 'done';
      paint((done ? 'Transmis au navigateur · ' : 'Téléchargement · ') + title, job.loaded, job.total, done);
      if (!done) return setTimeout(poll, 350);
      setTimeout(() => { row.remove(); syncActivity(); }, 15000);
    } catch { row.replaceChildren(element('p', 'Téléchargement interrompu · ' + title)); syncActivity(); }
  }
  setTimeout(poll, 200);
});
$('stop').onclick = async () => {
  if (!confirm('Arrêter le partage sur cet ordinateur ?')) return;
  try {
    const res = await fetch('/api/stop', { method: 'POST', headers: { 'X-Voisin': '1' } });
    if (!res.ok) throw new Error();
    ++refreshId; $('room').hidden = true; $('connection').textContent = 'Hors ligne';
    notice('Partage arrêté. Utilise le menu Voisin pour le réactiver.');
  } catch { notice('Impossible d’arrêter le partage.'); }
};
document.querySelector('form').onsubmit = event => {
  event.preventDefault(); pair($('pin').value).catch(error => notice(error.message));
};
const code = location.hash.slice(1);
if (code) history.replaceState(null, '', location.pathname);
try { if (!pc && /^\d{8}$/.test(code)) await pair(code); else await refresh(); }
catch (error) { showPairing(); notice(error.message); }
async function tick() {
  if (!document.hidden && !$('room').hidden) {
    try { await refresh(); } catch { $('connection').textContent = 'Connexion interrompue'; }
  }
  setTimeout(tick, 1200);
}
setTimeout(tick, 1200);
