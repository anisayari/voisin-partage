const $ = id => document.getElementById(id);
const pc = location.hostname === '127.0.0.1';
const queue = [];
let sending = false;
let signature;
let refreshId = 0;
const notice = message => { $('notice').textContent = message; };
const sizeText = bytes => {
  const units = ['o', 'Kio', 'Mio', 'Gio', 'Tio'];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) { bytes /= 1024; unit++; }
  return bytes.toLocaleString('fr-FR', { maximumFractionDigits: 1 }) + ' ' + units[unit];
};
function showPairing() {
  $('room').hidden = true;
  $('pairing').hidden = false;
  $('connection').textContent = 'Partage local';
}
async function pair(code = '') {
  const result = await fetch('/api/pair', { method: 'POST', headers: { 'X-Voisin': '1', 'X-Voisin-Code': code } });
  if (!result.ok) throw new Error((await result.json()).error);
  $('pin').value = '';
  notice('');
  await refresh();
}
function fileRow(file) {
  const row = document.createElement('li');
  const ext = document.createElement('span');
  ext.className = 'filetype';
  ext.textContent = file.name.match(/\.([a-z0-9]{1,5})$/i)?.[1].toUpperCase() || 'FICH.';
  const details = document.createElement('div');
  details.className = 'details';
  const name = document.createElement('strong');
  name.textContent = file.name;
  const meta = document.createElement('small');
  const date = new Date(file.date).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' });
  meta.textContent = [sizeText(file.size), file.source, date].join(' · ');
  details.append(name, meta);
  const link = document.createElement('a');
  link.className = 'download';
  link.href = '/f/' + file.id;
  link.download = file.name;
  link.textContent = 'Télécharger';
  link.setAttribute('aria-label', 'Télécharger ' + file.name);
  row.append(ext, details, link);
  return row;
}
async function refresh() {
  const id = ++refreshId;
  const response = await fetch('/api/state');
  if (id !== refreshId) return;
  if (response.status === 401) {
    if (pc) return pair();
    return showPairing();
  }
  if (!response.ok) throw new Error('Impossible de lire la liste des fichiers.');
  const data = await response.json();
  if (id !== refreshId) return;
  $('pairing').hidden = true;
  $('room').hidden = false;
  $('stop').hidden = !data.onPC;
  $('connection').textContent = data.onPC ? 'Ordinateur hôte' : 'Appareil associé';
  if (data.invitation?.url) {
    $('invite').hidden = false;
    $('digits').textContent = data.invitation.code.replace(/(.{4})(.{4})/, '$1 $2');
    $('address').textContent = data.invitation.url;
    if ($('qr').getAttribute('src') !== data.invitation.qr) $('qr').src = data.invitation.qr;
  } else if (pc) notice('Connecte le PC au réseau local, puis relance Voisin pour associer un appareil.');
  const next = JSON.stringify(data.files);
  if (signature !== next) {
    signature = next;
    $('files').replaceChildren(...data.files.map(fileRow));
    $('empty').hidden = data.files.length > 0;
    $('count').textContent = data.files.length;
  }
}
function upload(file) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/files');
    xhr.setRequestHeader('X-Voisin', '1');
    xhr.setRequestHeader('X-Voisin-Name', encodeURIComponent(file.name));
    xhr.upload.onprogress = event => {
      if (event.lengthComputable && event.total) $('progress').value = 100 * event.loaded / event.total;
    };
    xhr.onerror = () => reject(new Error('Connexion interrompue. Sélectionne à nouveau le fichier.'));
    xhr.onload = () => {
      if (xhr.status === 200) resolve();
      else reject(new Error(xhr.response?.error || 'Transfert interrompu.'));
    };
    xhr.responseType = 'json';
    xhr.send(file);
  });
}
async function enqueue(files) {
  queue.push(...files);
  if (sending || !queue.length) return;
  sending = true;
  $('errors').replaceChildren();
  $('transfer').hidden = false;
  let completed = 0;
  while (queue.length) {
    const file = queue.shift();
    $('current').textContent = file.name;
    $('progress').value = 0;
    try { await upload(file); completed++; }
    catch (error) {
      const li = document.createElement('li');
      li.textContent = file.name + ' · ' + error.message;
      $('errors').append(li);
    }
  }
  sending = false;
  $('transfer').hidden = true;
  if (completed) notice(completed === 1 ? 'Fichier partagé.' : completed + ' fichiers partagés.');
  await refresh().catch(error => notice(error.message));
}
$('choose').onclick = () => $('picker').click();
$('stop').onclick = async () => {
  if (!confirm('Arrêter le serveur de partage sur ce PC ?')) return;
  try {
    const response = await fetch('/api/stop', { method: 'POST', headers: { 'X-Voisin': '1' } });
    if (!response.ok) throw new Error('Impossible d’arrêter le serveur.');
    ++refreshId;
    $('room').hidden = true;
    $('connection').textContent = 'Hors ligne';
    notice('Partage arrêté. Pour le relancer, double-clique sur Ouvrir Voisin.cmd.');
  } catch (error) { notice(error.message); }
};
$('picker').onchange = event => {
  enqueue(Array.from(event.target.files));
  event.target.value = '';
};
for (const event of ['dragenter', 'dragover', 'dragleave', 'drop']) {
  $('drop').addEventListener(event, e => {
    e.preventDefault();
    $('drop').classList.toggle('drag', event === 'dragenter' || event === 'dragover');
    if (event === 'drop') enqueue(Array.from(e.dataTransfer.files));
  });
}
document.querySelector('form').onsubmit = event => {
  event.preventDefault();
  pair($('pin').value).catch(error => notice(error.message));
};
const inviteCode = location.hash.slice(1);
if (inviteCode) history.replaceState(null, '', location.pathname);
try {
  if (!pc && /^\d{8}$/.test(inviteCode)) await pair(inviteCode);
  else await refresh();
} catch (error) { showPairing(); notice(error.message); }
setInterval(() => {
  if (!document.hidden && !$('room').hidden) refresh().catch(() => {
    $('connection').textContent = 'Connexion interrompue';
  });
}, 3500);
