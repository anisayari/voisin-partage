import { updatePeers } from './pairing.js';
import { createVerifier } from './verify.js';
import { confirmResume, createRecovery, duration, marker, transferAudience } from './recovery.js';
const $ = id => document.getElementById(id);
const pc = location.hostname === '127.0.0.1';
const notice = text => { $('notice').textContent = text; };
const defaultIntro = $('room-intro').textContent;
const batches = [];
let sending = false, device, groups = new Map(), pickerThread, pickerRecipient;
let signature, refreshId = 0;
let recipients = new Set(), activeSession, pickerSession;
const aliases = new Map(); // host tab only; never key names by device or IP
let pickerMinutes;
function sessionName(id) {
  const short = marker(id);
  const distinct = [...recipients].some(other => other !== id && marker(other) === short) ? id : short;
  return distinct + (aliases.get(id) ? ' (' + aliases.get(id) + ')' : '');
}
let currentUpload;
const noSelection = 'choose-session';
const available = id => Boolean(activeSession) && (id === '' || recipients.has(id));
const unavailableMessage = 'Session unavailable. Choose another recipient before sending.';
const session = () => activeSession;
const verifier = createVerifier(session, sizeText);
const recovery = createRecovery({ session, available, queue:runBatch, notice, refresh, sizeText });
const mutation = () => ({ 'X-Voisin':'1', 'X-Voisin-Session':activeSession });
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
function actionLabel(control, label) {
  control.title = label;
  control.setAttribute('aria-label', label);
}
function iconAction(tag, symbol, label) {
  const control = element(tag, '', 'exchange-action');
  control.dataset.action = symbol;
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
  actionLabel(button, 'Remove shared copies sent to this session (' + downloaded.length + ')');
  button.onclick = () => removeFiles(downloaded);
}
async function removeFiles(files) {
  if (!files.length) return;
  const label = files.length === 1 ? '“' + files[0].name + '”' : countText(files.length);
  if (!confirm('Remove ' + label + ' from Voisin on the host? This removes the shared copy for all devices.')) return;
  const owner = activeSession;
  let removed = 0;
  try {
    for (const file of files) {
      if (owner !== activeSession) return;
      const res = await fetch('/api/remove/' + file.id, { method: 'POST', headers: mutation() });
      if (!res.ok) throw new Error((await res.json()).error);
      removed++;
    }
  } catch (error) { if (owner === activeSession) alert(error.message); }
  if (owner !== activeSession) return;
  if (removed) notice(countText(removed) + ' no longer shared. Previously saved downloads remain.');
  await refresh().catch(error => notice(error.message));
}
const clock = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'medium' });
const bytes = new Intl.NumberFormat('en');
const byName = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
const searchText = text => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const fileDate = file => file.date == null ? NaN : new Date(file.date).getTime();
const query = $('file-query');
const filters = [query, $('file-source'), $('file-delivery'), $('file-order')];
const pageSize = 40;
let limit = pageSize, previousSearch;
let fileIndex = [];

function fileInfo(file, exact = false) {
  const block = element('div', '', 'details');
  const name = element('strong', file.name);
  name.id = 'file-name-' + file.id;
  name.dir = 'auto';
  const meta = element('small', '', 'file-meta');
  meta.id = 'file-meta-' + file.id;
  const size = Number.isFinite(file.size) ? sizeText(file.size) : 'Size unknown';
  const extra = exact && Number.isFinite(file.size) && file.size >= 1024 ? ' (' + bytes.format(file.size) + ' B)' : '';
  meta.append(source(file) + ' · ' + size + extra + ' · ');
  const date = fileDate(file);
  if (Number.isFinite(date)) {
    const time = element('time', clock.format(date));
    time.dateTime = new Date(date).toISOString();
    meta.append(time);
  } else meta.append('Time unknown');
  const status = file.downloaded ? 'Sent to this session' : 'No delivery recorded here';
  meta.append(' ', element('span', status, file.downloaded ? 'delivery sent' : 'delivery'));
  if (file.readUntil) meta.append(' · ', file.expired ? 'Expired · host only' :
    'Guest downloads until ' + new Date(file.readUntil).toLocaleString());
  block.append(name, meta);
  if (file.sha256) {
    const proof = element('details', '', 'checksum');
    const toggle = element('summary', 'SHA-256');
    toggle.dataset.action = 'proof';
    toggle.setAttribute('aria-label', 'SHA-256 of ' + file.name);
    proof.append(toggle, element('code', file.sha256));
    const button = element('button', 'Check saved copy', 'check-copy');
    button.type = 'button';
    button.dataset.action = 'check';
    button.setAttribute('aria-label', 'Check saved copy of ' + file.name);
    button.onclick = () => verifier.open(file);
    const tools = element('div', '', 'integrity');
    tools.append(button, proof);
    block.append(tools);
  }
  return block;
}
function fileLine(line, file, box, tools) {
  if (previousSearch?.id === file.id) {
    const back = element('button', 'Back to results', 'back-to-results');
    back.type = 'button';
    back.dataset.action = 'back';
    back.onclick = restoreSearch;
    box.prepend(back);
  }
  line.id = 'shared-file-' + file.id;
  line.classList.add('file-line');
  line.tabIndex = -1;
  if (line.tagName === 'DIV') line.setAttribute('role', 'group');
  line.setAttribute('aria-labelledby', 'file-name-' + file.id);
  line.append(box, tools);
  for (const item of [line, ...line.querySelectorAll('[data-action]')]) {
    item.setAttribute('aria-describedby', 'file-meta-' + file.id);
  }
}

function exchangeRows() {
  const rows = [];
  for (const [id, files] of groups) {
    const row = element('li', '', 'exchange-row');
    row.id = 'exchange-' + id;
    row.tabIndex = -1;
    const latest = files[0];
    const first = files[files.length - 1];
    const single = files.length === 1;
    const head = element('div', '', 'exchange-line');
    const date = fileDate(latest);
    const box = single ? fileInfo(first) : details(countText(files.length),
      source(latest) + ' · ' + (Number.isFinite(date) ? clock.format(date) : 'Time unknown'));
    const actions = element('div', '', 'exchange-tools');
    const reply = iconAction('button', 'reply', 'Reply with files to ' + first.name);
    const audience = first.recipient || '';
    const mixed = files.some(file => (file.recipient || '') !== audience);
    const limited = files.some(file => file.readUntil);
    box.append(element('small', files.every(file => file.expired) ? 'Expired · host only' :
      mixed ? 'Different recipients · start a new exchange to reply' :
      !available(audience) ? 'Session ' + marker(audience) + ' disconnected · host only' :
      audience ? 'Host + session ' + sessionName(audience) : 'All paired devices · including future guests'));
    if (limited) box.append(element('small', 'Timed exchange · start a new exchange to choose access again.'));
    reply.disabled = mixed || limited || !available(audience);
    reply.title = mixed || limited ? 'Choose recipients for a new exchange' :
      !available(audience) ? 'Session disconnected. Start a new exchange.' :
      (audience ? 'Reply to host and session ' + sessionName(audience) : 'Reply to all paired devices');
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
      if (downloaded.length) actions.append(removeAction(downloaded, 'Remove copies sent to this session in this exchange (' + downloaded.length + ')'));
    }
    if (single) fileLine(head, first, box, actions);
    else head.append(box, actions);
    row.append(head);
    if (!single) {
      const items = element('ul', '', 'exchange-files');
      for (const file of files) {
        const item = element('li', '', 'exchange-line');
        const tools = element('div', '', 'exchange-tools');
        tools.append(downloadAction(file));
        if (pc || file.downloaded) tools.append(removeAction([file], 'Remove ' + file.name));
        fileLine(item, file, fileInfo(file), tools);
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
  return rows;
}

// An active filter lists individual files. Never show an exchange-wide ZIP or
// cleanup beside a partial result: those actions still cover the whole group.
function highlight(node, entry, words) {
  const original = entry.file.name;
  // Folding can change character offsets. Never rewrite a displayed filename.
  if (!words.length || entry.key.length !== original.length) {
    node.textContent = original;
    return;
  }
  const marked = new Uint8Array(original.length);
  for (const word of words) {
    for (let at = entry.key.indexOf(word); at >= 0; at = entry.key.indexOf(word, at + 1)) {
      marked.fill(1, at, at + word.length);
    }
  }
  node.replaceChildren();
  for (let i = 0; i < original.length;) {
    let end = i + 1;
    while (marked[end] === marked[i]) end++;
    const part = original.slice(i, end);
    node.append(marked[i] ? element('mark', part) : part);
    i = end;
  }
}

function resultRow(entry, words) {
  const { file } = entry;
  if (!entry.row) {
    const row = element('li', '', 'exchange-row');
    const line = element('div', '', 'exchange-line');
    const tools = element('div', '', 'exchange-tools');
    const show = element('button', 'Show exchange', 'secondary show-exchange');
    show.type = 'button';
    show.dataset.action = 'show';
    show.setAttribute('aria-label', 'Show exchange for ' + file.name);
    show.onclick = () => showInExchange(file);
    tools.append(downloadAction(file), show);
    fileLine(line, file, fileInfo(file, true), tools);
    row.append(line);
    entry.row = row;
  }
  highlight(entry.row.querySelector('strong'), entry, words);
  return entry.row;
}

// A changed listing must not close a checksum or move keyboard focus to a
// different file with the same name. Use only stable file/exchange IDs here.
function replaceRows(rows) {
  const list = $('threads');
  const focus = document.activeElement;
  const previous = focus?.closest('.file-line, .exchange-row');
  const opened = [...list.querySelectorAll('.checksum[open]')].map(el => el.closest('.file-line').id);
  const rect = previous && focus.getBoundingClientRect();
  list.replaceChildren(...rows);
  for (const id of opened) {
    const proof = $(id)?.querySelector('.checksum');
    if (proof) proof.open = true;
  }
  if (!previous) return;
  const owner = $(previous.id);
  const action = focus.dataset.action;
  const control = owner && action && [...owner.querySelectorAll('[data-action]')].find(el =>
    el.dataset.action === action && !el.disabled && el.closest('.file-line, .exchange-row') === owner);
  const next = control || owner || ($('file-finder').hidden ? $('exchange-heading') : query);
  next.focus({ preventScroll: true });
  if (rect.bottom > 0 && rect.top < innerHeight) next.scrollIntoView({ block: 'nearest' });
}

function compareDates(a, b, order = -1) {
  if (!Number.isFinite(a.date)) return Number.isFinite(b.date) ? 1 : 0;
  if (!Number.isFinite(b.date)) return -1;
  return order * (a.date - b.date);
}

function renderFinder() {
  const words = searchText(query.value).split(/\s+/).filter(Boolean);
  const origin = $('file-source').value;
  const delivery = $('file-delivery').value;
  const filtering = Boolean(words.length || origin || delivery);
  const finder = $('file-finder');
  const wasFocused = finder.contains(document.activeElement);
  const more = $('file-more');
  finder.hidden = !filtering && !fileIndex.length;
  $('file-options').hidden = !filtering;
  $('download-all').hidden = filtering || fileIndex.length < 2;
  if (!filtering) {
    more.hidden = true;
    for (const entry of fileIndex) entry.row = undefined;
    $('file-order').value = 'newest';
    $('file-results').textContent = '';
    $('file-empty').hidden = true;
    configureCleanup($('clean-all'), [...groups.values()].flat());
    replaceRows(exchangeRows());
    if (wasFocused && finder.hidden) $('exchange-heading').focus();
    return;
  }

  $('clean-all').hidden = true;
  const matches = fileIndex.filter(({ file, key }) =>
    (!origin || mine(file) === (origin === 'mine')) &&
    (!delivery || Boolean(file.downloaded) === (delivery === 'sent')) &&
    words.every(word => key.includes(word)));
  // The index is already newest-first. Stable sorting keeps that tie-breaker.
  switch ($('file-order').value) {
    case 'oldest': matches.sort((a, b) => compareDates(a, b, 1)); break;
    case 'size': matches.sort((a, b) => (b.file.size ?? -1) - (a.file.size ?? -1)); break;
    case 'name': matches.sort((a, b) => byName.compare(a.file.name, b.file.name)); break;
  }
  // Filter the full list, but don't lay out hundreds of rows on every key.
  // Keep the focused result visible when a newer file arrives ahead of it.
  const focused = document.activeElement?.closest('.file-line')?.id;
  if (focused && matches.length > limit) {
    const index = matches.findIndex(entry => 'shared-file-' + entry.file.id === focused);
    if (index >= limit) limit = (Math.floor(index / pageSize) + 1) * pageSize;
  }
  const remaining = matches.length - limit;
  more.hidden = remaining <= 0;
  if (!more.hidden) more.textContent = 'Show ' + Math.min(pageSize, remaining) + ' more';
  const label = matches.length + ' of ' + countText(fileIndex.length) + (remaining > 0 ? ' · ' + limit + ' shown' : '');
  if ($('file-results').textContent !== label) $('file-results').textContent = label;
  $('file-empty').hidden = !fileIndex.length || Boolean(matches.length);
  replaceRows(matches.slice(0, limit).map(entry => resultRow(entry, words)));
}

function renderThreads() {
  const control = document.activeElement;
  fileIndex = [...groups.values()].flat().map(file => ({
    file, date: fileDate(file), key: searchText(file.name)
  })).sort(compareDates);
  if (previousSearch && !fileIndex.some(entry => entry.file.id === previousSearch.id)) previousSearch = undefined;
  $('count').textContent = groups.size;
  $('empty').hidden = groups.size > 0;
  renderFinder();
  updateArrival();
  if (['arrival-open', 'download-all', 'clean-all', 'file-more'].includes(control?.id) && control.closest('[hidden]')) {
    ($('file-finder').hidden ? $('exchange-heading') : query).focus();
  }
}

function resetFinder() {
  query.value = $('file-source').value = $('file-delivery').value = '';
  $('file-order').value = 'newest';
  previousSearch = undefined;
  limit = pageSize;
}
function showInExchange(file) {
  if (!$('file-options').hidden) {
    const search = { id: file.id, values: filters.map(field => field.value), limit };
    resetFinder();
    previousSearch = search;
    renderFinder();
  }
  const target = $('shared-file-' + file.id);
  target?.focus({ preventScroll: true });
  target?.scrollIntoView({ block: 'center' });
}
function restoreSearch(event) {
  event.stopPropagation(); // Navigating back does not mark the whole group as read.
  const { id, values, limit: shown } = previousSearch;
  previousSearch = undefined;
  filters.forEach((field, i) => { field.value = values[i]; });
  limit = shown;
  renderFinder();
  const action = $('shared-file-' + id)?.querySelector('.show-exchange');
  (action || query).focus();
}
function clearFilters() {
  resetFinder();
  renderFinder();
  if (!$('file-finder').hidden) query.focus();
}
function changeFilters() {
  limit = pageSize;
  previousSearch = undefined;
  renderFinder();
}
query.oninput = changeFilters;
query.onkeydown = event => {
  if (event.isComposing) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    clearFilters();
  } else if (event.key === 'Enter' && !$('file-options').hidden) {
    event.preventDefault();
    $('threads').querySelector('.file-line')?.focus();
  }
};
for (const select of filters.slice(1)) select.onchange = changeFilters;
$('file-reset').onclick = clearFilters;
$('file-more').onclick = () => {
  const firstNew = $('threads').childElementCount;
  limit += pageSize;
  renderFinder();
  $('threads').children[firstNew]?.querySelector('.file-line')?.focus();
};

function markRead(id) {
  for (const file of groups.get(id) || []) read.add(file.id);
  try { localStorage.setItem('voisin-read', JSON.stringify([...read])); } catch {}
  $('exchange-' + id)?.querySelector('.fresh')?.remove();
  updateArrival();
}
function updateArrival() {
  const unread = file => !mine(file) && !read.has(file.id);
  const latest = fileIndex.find(entry => unread(entry.file));
  $('arrival').hidden = !latest;
  if (!latest) {
    $('arrival-text').textContent = '';
    $('arrival-open').onclick = null;
    return;
  }
  const { file } = latest;
  const id = file.exchange || file.id;
  const count = groups.get(id).filter(unread).length;
  const label = count === 1 ? 'File received · ' + file.name : count + ' files received';
  if ($('arrival-text').textContent !== label) $('arrival-text').textContent = label;
  $('arrival-open').onclick = () => {
    showInExchange(file);
    markRead(id);
  };
}
function syncActivity() {
  const children = ['outgoing', 'incoming', 'downloads', 'errors'].map($);
  $('activity').hidden = children.every(el => !el.children.length);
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
function networkAdvice(transport, expires) {
  // Guest pages can see their transport before entering a code. The local
  // tray uses loopback HTTP even when the network listener requires TLS.
  const mode = pc ? transport : location.protocol.slice(0, -1);
  $('plain-network').hidden = mode !== 'http';
  $('secure-network').hidden = mode !== 'https';
  const expiration = $('certificate-due');
  if (pc && mode === 'https' && Number.isFinite(expires)) {
    const text = ' Host certificate expires ' + new Date(expires).toLocaleString('en', { dateStyle:'medium', timeStyle:'short' }) + '.';
    if (expiration.textContent !== text) expiration.textContent = text;
    expiration.hidden = false;
  } else expiration.hidden = true;
  const peer = mode === 'https' ? 'Only HTTPS computers with trusted certificates can pair.'
    : mode === 'http' ? 'Use a trusted network: traffic is not encrypted.' : 'Use a trusted private network.';
  if ($('peer-transport').textContent !== peer) $('peer-transport').textContent = peer;
}
networkAdvice();

// A new cookie can arrive in another tab. Never show the previous session's
// filenames or let one of its paused sends continue under the new pairing.
function leaveRoom() {
  currentUpload?.controller.abort();
  batches.length = 0;
  activeSession = sessionsSignature = signature = undefined;
  pickerSession = pickerThread = pickerRecipient = null;
  recipients.clear();
  aliases.clear();
  $('my-full-id').textContent = '';
  $('access-help').open = false;
  $('read-limit').value = '';
  groups.clear();
  fileIndex = [];
  resetFinder();
  verifier.close();
  recovery.clear();
  $('picker').value = '';
  for (const key of ['threads', 'errors', 'outgoing', 'incoming', 'downloads', 'guests']) $(key).replaceChildren();
  $('arrival-text').textContent = '';
  $('arrival-open').onclick = null;
  $('arrival').hidden = true;
  $('room-intro').textContent = defaultIntro;
  $('session-help').open = false;
  $('my-session').textContent = '';
  $('recipient').replaceChildren();
  syncActivity();
}

function showPairing() {
  leaveRoom();
  updatePeers({ onPC: false });
  $('room').hidden = true; $('pairing').hidden = false; $('connection').textContent = 'Local file sharing';
}
function interrupted() {
  $('connection').textContent = 'Connection interrupted';
  updatePeers({ onPC: pc, discovery: 'paused' });
  if (!pc) return;
  networkAdvice();
  $('invite').hidden = true;
  $('digits').textContent = ''; $('qr').removeAttribute('src'); $('address').textContent = '';
  $('network').hidden = false;
  $('network-message').textContent = 'Waiting for Voisin to reconnect…';
}
async function pair(code = '') {
  const res = await fetch('/api/pair', {
    method: 'POST', headers: { 'X-Voisin': '1', 'X-Voisin-Code': code }, signal: AbortSignal.timeout?.(15000)
  });
  if (!res.ok) {
    const message = (await res.json()).error;
    if (pc || ![401, 410, 429].includes(res.status)) throw new Error(message);
    showPairing();
    notice(message);
    $('pin').select();
    return;
  }
  $('pin').value = ''; notice(''); await refresh();
  if (!pc) {
    if (activeSession) $('room-intro').textContent = 'New session. Compare its number with the host.';
    else notice('Could not keep the new session. Check browser cookies and use the current code.');
  }
}
async function connectGuest(code) {
  const submit = $('pairing').querySelector('button');
  if (submit.disabled) return;
  submit.disabled = true;
  $('retry-connection').hidden = true;
  notice('');
  try {
    await refresh(code);
  } catch {
    // A failed check is not a request for a new session. Retry without
    // replaying the invitation, even if a pairing response was lost.
    interrupted();
    $('pin').value = '';
    $('pairing').hidden = true;
    notice('Could not check your session. Check that sharing is on and both devices are on the same network.');
    $('retry-connection').hidden = false;
  } finally { submit.disabled = false; }
}
let sessionsSignature;
function updateSendButton() {
  const unavailable = !available($('recipient').value);
  $('choose').disabled = unavailable;
  const everyone = $('recipient').value === '';
  const warning = $('recipient-warning');
  warning.hidden = false;
  warning.textContent = unavailable
    ? 'Select a session or explicitly choose all paired devices.'
    : (everyone ? 'All paired devices, including people joining later' :
      'Host + session ' + sessionName($('recipient').value)) + ' · ' + duration($('read-limit').value) + '.';
}
$('recipient').onchange = updateSendButton;
$('read-limit').onchange = updateSendButton;
function updateAudience(data) {
  const selector = $('recipient');
  const ids = data.onPC ? data.guests : [data.sessionId];
  const next = JSON.stringify([data.sessionId, ids]);
  if (next === sessionsSignature) return;
  sessionsSignature = next;
  recipients = new Set(ids);
  for (const id of aliases.keys()) if (!recipients.has(id)) aliases.delete(id);
  $('limit-control').hidden = !data.accessLimits;
  const previous = activeSession === data.sessionId ? selector.value : noSelection;
  activeSession = data.sessionId;
  // A new pairing or a new cookie never inherits a broad audience.
  const selected = previous === noSelection && !data.onPC ? data.sessionId : previous;
  const prompt = new Option('Choose who can read new files', noSelection);
  prompt.disabled = true;
  selector.replaceChildren(prompt);
  $('my-session').textContent = data.onPC ? 'Active guest sessions (' + ids.length + ')' : 'Your session: ' + marker(data.sessionId);
  $('my-full-id').textContent = data.onPC ? '' : 'Full session number: ' + data.sessionId;
  $('guests').replaceChildren();
  for (const id of ids) {
    const short = marker(id);
    const option = new Option(data.onPC ? 'Host + session ' + sessionName(id) : 'Only this session and the host', id);
    selector.add(option);
    if (!data.onPC) continue;
    const row = element('div', '', 'guest-target');
    const name = element('input');
    name.type = 'text';
    name.autocomplete = 'off';
    name.maxLength = 24;
    name.placeholder = 'Name in this tab (optional)';
    name.value = aliases.get(id) || '';
    name.setAttribute('aria-label', 'Name in this tab for session ' + id);
    name.oninput = () => {
      aliases.set(id, name.value.replace(/[\p{Cf}\p{Cc}]/gu, '').trim());
      option.textContent = 'Host + session ' + sessionName(id);
      updateSendButton();
      signature = undefined;
    };
    const disconnect = element('button', 'Disconnect ' + short);
    disconnect.type = 'button';
    disconnect.onclick = async () => {
      if (!confirm('Disconnect session ' + sessionName(id) + ' and interrupt its transfers? Saved files and computer pairings remain.')) return;
      try {
        const response = await fetch('/api/disconnect/' + id, { method: 'POST', headers: mutation() });
        if (!response.ok || !(await response.json()).disconnected) throw new Error();
        notice('Session ' + short + ' ended. Its private files are now host only. Computer pairings, group shares and saved copies remain.');
        await refresh();
        selector.focus();
      } catch { notice('Disconnect not confirmed. Check the current sessions.'); }
    };
    row.append(element('strong', short), name, disconnect);
    $('guests').append(row);
  }
  // Never silently widen a selection when a device disconnects.
  const broad = document.createElement('optgroup');
  broad.label = 'Wider access';
  broad.append(new Option('All paired devices · including future guests', ''));
  selector.append(broad);
  if (selected !== noSelection && !available(selected)) {
    const option = new Option('Session unavailable', selected);
    option.disabled = true;
    selector.add(option);
  }
  selector.value = selected;
  updateSendButton();
}

async function refresh(invitationCode) {
  const id = ++refreshId;
  const res = await fetch('/api/state', { signal: AbortSignal.timeout?.(15000) });
  if (id !== refreshId) return;
  if (res.status === 401) {
    // A QR code invites a browser to this host, not to a specific session.
    // Pairing again would replace the cookie for private files and resumes.
    if (pc || invitationCode) return pair(invitationCode);
    if (!$('room').hidden) notice('This session ended. Enter the current code to pair again.');
    return showPairing();
  }
  if (!res.ok) throw new Error('Sharing is unavailable.');
  const data = await res.json();
  if (id !== refreshId) return;
  if (activeSession && activeSession !== data.sessionId) {
    leaveRoom();
    notice('New session. Check the recipient and ask the host to resend missing files.');
  }
  updatePeers(data);
  networkAdvice(data.transport, data.tlsExpires);
  updateAudience(data);
  verifier.update(data.files);
  recovery.update(data.pending || [], livePartials());
  $('pairing').hidden = true; $('room').hidden = false;
  if (invitationCode) {
    $('pin').value = '';
    $('room-intro').textContent = 'Already connected. Keeping session ' + data.sessionId.slice(0, 8) + '.';
  }
  $('stop').hidden = !data.onPC;
  $('retention-option').hidden = !data.onPC || typeof data.clearOnExit !== 'boolean';
  if (!$('clear-on-exit').disabled) $('clear-on-exit').checked = Boolean(data.clearOnExit);
  $('retention').hidden = !data.clearOnExit;
  $('cleanup-warning').hidden = !data.cleanupWarning;
  $('connection').textContent = data.onPC ? 'Host computer' : 'Paired device';
  $('invite').hidden = !data.invitation?.url;
  $('network').hidden = !data.onPC || !$('invite').hidden;
  $('room').classList.toggle('guest-layout', !data.onPC);
  $('leave').hidden = data.onPC;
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
function enqueue(files, exchange = newId(), recipient = $('recipient').value, session = activeSession, minutes = $('read-limit').value) {
  if (!files.length) return;
  if (session !== activeSession || !available(recipient)) return notice(unavailableMessage);
  if (minutes && $('limit-control').hidden) return notice('Timed sharing unavailable. Nothing was sent.');
  if ((!recipient || pc) && !confirm('Share ' + countText(files.length) + ' with ' +
      (recipient ? 'the host and session ' + sessionName(recipient) : 'all paired devices, including future guests') +
      ' · ' + duration(minutes) + '?')) return;
  return runBatch(files.map(file => ({ file, exchange, recipient, session, minutes })));
}

function reportFailure(job, error) {
  const name = job.resume?.name || job.file.name;
  const audience = transferAudience(job.recipient);
  const row = element('li', name + ' · ' + audience + ' · ' + error.message);
  if (error.retry) {
    const resume = element('button', 'Resume sending');
    resume.type = 'button';
    actionLabel(resume, 'Resume sending · ' + name + ' · ' + audience);
    row.dataset.partial = job.id || job.resume?.id || '';
    resume.onclick = () => {
      if (job.session !== activeSession || !row.isConnected) return;
      if (!available(job.recipient)) return notice('Original session unavailable. Select the file again for a new exchange.');
      if (!confirmResume(name, job.recipient, job.minutes)) return;
      row.remove();
      runBatch([job]);
    };
    row.append(resume);
  }
  const dismiss = element('button', 'Dismiss');
  dismiss.type = 'button';
  dismiss.className = 'secondary';
  dismiss.onclick = () => { row.remove(); syncActivity(); };
  row.append(dismiss);
  $('errors').append(row);
  syncActivity();
}

function livePartials() {
  const hidden = new Set([...$('errors').children].map(row => row.dataset.partial));
  for (const job of [...batches.flat(), currentUpload?.job]) {
    if (job) hidden.add(job.id || job.resume?.id);
  }
  return hidden;
}

// A receipt completes the send. Do not hold the next batch behind a state
// read. Regular polling catches up if more batches finish during this read.
let refreshingUploads = false;
async function refreshAfterSending(session) {
  if (refreshingUploads) return;
  refreshingUploads = true;
  const state = refresh();
  const id = refreshId;
  try { await state; }
  catch (error) {
    if (session === activeSession && id === refreshId) notice(error.message);
  } finally { refreshingUploads = false; }
}

async function runBatch(batch) {
  batches.push(batch);
  if (sending) return;
  sending = true;
  try {
    while (batches.length) {
      const jobs = batches.shift();
      const session = jobs[0].session;
      const total = jobs.reduce((n, job) => n + job.file.size, 0);
      let loaded = 0, success = 0;
      for (const job of jobs) {
        if (session !== activeSession) break;
        const { file } = job;
        const title = (job.resume?.name || file.name) + ' · ' + transferAudience(job.recipient);
        const controller = new AbortController();
        currentUpload = { job, controller };
        const progress = element('div'), pause = element('button', 'Pause this file', 'secondary');
        const panel = element('div', '', 'send-current');
        pause.type = 'button';
        pause.onclick = () => {
          pause.disabled = true;
          controller.abort(Object.assign(new Error('Paused. Resume here or reselect the original after a reload if the host received a block.'),
            { retry:true }));
        };
        panel.append(progress, pause);
        $('outgoing').replaceChildren(panel);
        const update = (bytes, verifying, checked) => {
          if (session !== activeSession) return;
          pause.hidden = verifying || bytes === file.size;
          const label = verifying ? 'Sending and verifying · ' : 'Sending · ';
          progress.replaceChildren(checked != null
            ? meter('Checking source · ' + title, checked, file.size, checked === file.size)
            : meter(label + title, loaded + bytes, total));
          syncActivity();
        };
        update(job.offset || 0);
        try {
          const { upload } = await import('./upload.js');
          if (session !== activeSession || !available(job.recipient)) throw new Error(unavailableMessage);
          await upload(job, update, controller.signal);
          success++;
          loaded += file.size;
        } catch (error) {
          if (session === activeSession) reportFailure(job, error);
        } finally { currentUpload = undefined; }
      }
      if (session !== activeSession) continue;
      const summary = success === jobs.length ? meter(countText(success) + ' verified on host', loaded, total, true)
        : element('p', success + ' of ' + countText(jobs.length) + ' verified on host.');
      $('outgoing').replaceChildren(summary);
      syncActivity();
      if (!batches.length) void refreshAfterSending(session);
    }
  } finally { sending = false; }
}

function choose(id, recipient = $('recipient').value) {
  if (!available(recipient)) return notice(unavailableMessage);
  pickerSession = activeSession;
  pickerThread = id;
  pickerRecipient = recipient;
  pickerMinutes = $('read-limit').value;
  $('picker').click();
}
$('choose').onclick = () => choose();
$('picker').onchange = e => { enqueue([...e.target.files], pickerThread, pickerRecipient, pickerSession, pickerMinutes); e.target.value = ''; };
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
    if (!row.isConnected) return;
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
      paint((done ? 'Sent to this session · check the saved file on your device · ' : 'Downloading · ') + title, job.loaded, job.total, done);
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
      method: 'POST', headers: { ...mutation(), 'X-Voisin-Clear-On-Exit': enabled ? '1' : '0' }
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
$('leave').onclick = async event => {
  const button = event.currentTarget;
  const owner = activeSession;
  if (pc || !owner || !confirm('Leave this session and interrupt its transfers? Shared files stay on the host. This will not forget a favorite computer.')) return;
  button.disabled = true;
  try {
    const response = await fetch('/api/leave', {
      method:'POST', headers:mutation(), signal:AbortSignal.timeout(15000),
    });
    if (owner !== activeSession) return;
    if (!response.ok || !(await response.json()).disconnected) throw new Error();
    if (owner !== activeSession) return;
    ++refreshId;
    showPairing();
    $('pin').focus();
    notice('You left the session. Its private files are now host only. Pairings, group shares and saved copies remain.');
  } catch {
    if (owner === activeSession) {
      notice('Could not confirm disconnection. Check the connection and try again.');
      await refresh().catch(interrupted);
    }
  } finally { button.disabled = false; }
};
$('stop').onclick = async () => {
  const prompt = $('retention').hidden ? 'Stop sharing on this computer?' :
    'Stop sharing and delete all shared copies? Original files and downloads saved elsewhere will stay.';
  if (!confirm(prompt)) return;
  try {
    const res = await fetch('/api/stop', { method: 'POST', headers: mutation() });
    if (!res.ok) throw new Error();
    ++refreshId; leaveRoom(); $('room').hidden = true; $('connection').textContent = 'Offline';
    networkAdvice();
    updatePeers({ onPC: false });
    notice('Sharing stopped. Use the Voisin menu to turn it back on.');
  } catch { notice('Could not stop sharing.'); }
};
document.querySelector('form').onsubmit = event => {
  event.preventDefault(); connectGuest($('pin').value);
};
$('retry-connection').onclick = () => connectGuest();
let waitingForHost = false;
const code = location.hash.slice(1);
if (code) history.replaceState(null, '', location.pathname);
try {
  if (!pc && /^join=[a-f0-9]{64}$/.test(code)) {
    const response = await fetch('/api/desktop/join', { method: 'POST', headers: { 'X-Voisin': '1', 'X-Voisin-Ticket': code.slice(5) } });
    if (!response.ok) throw new Error((await response.json()).error);
    await refresh();
  } else if (!pc) await connectGuest(/^\d{8}$/.test(code) ? code : undefined);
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
