const $ = id => document.getElementById(id);
let computers = [], selected, signature, pending = false;
function element(tag, text, cls) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
async function action(key, command, pin = '') {
  const res = await fetch('/api/peers/' + key + '/' + command, {
    method: 'POST', headers: { 'X-Voisin': '1', 'X-Voisin-Code': pin }
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}
function select(peer) {
  selected = peer.id;
  $('peer-label').textContent = 'Pairing code from ' + peer.name;
  $('peer-form').hidden = false;
  $('peer-pin').value = '';
  $('peer-favorite').checked = peer.favorite;
  $('peer-feedback').textContent = '';
  $('peer-pin').focus();
}
function button(text, handler, cls = 'secondary') {
  const btn = element('button', text, cls);
  btn.type = 'button';
  btn.onclick = async () => {
    btn.disabled = true;
    try { await handler(); } catch (e) { $('peer-feedback').textContent = e.message; }
    finally { btn.disabled = false; }
  };
  return btn;
}
function row(peer) {
  const li = element('li', ''), info = element('div', '', 'details');
  info.append(element('strong', peer.name), element('small',
    [peer.favorite ? 'Favorite' : peer.paired ? 'Paired for this session' : 'Nearby', peer.online ? peer.address : 'Offline'].join(' · ')));
  const actions = element('div', '', 'peer-actions');
  if (peer.online && peer.paired) actions.append(button('Open exchanges', async () => {
    const tab = window.open('about:blank', '_blank');
    if (tab) tab.opener = null;
    try {
      const { url } = await action(peer.id, 'open');
      if (tab) tab.location.replace(url); else location.assign(url);
    } catch (error) { tab?.close(); throw error; }
  }, 'open'));
  if (peer.online) actions.append(button(peer.paired ? 'Pair again' : 'Pair', () => select(peer)));
  if (peer.paired) actions.append(button('Forget', async () => {
    if (!confirm('Forget ' + peer.name + ' and revoke its access to this computer?')) return;
    await action(peer.id, 'forget');
    $('peer-feedback').textContent = 'Pairing removed here. Reconnecting this computer requires pairing again. Saved downloads remain.';
    await reload();
  }, 'remove'));
  li.append(info, actions);
  return li;
}
async function reload() {
  const res = await fetch('/api/state');
  if (res.ok) updatePeers(await res.json());
}
export function updatePeers(data) {
  $('peer-menu').hidden = !data.onPC;
  if (!data.onPC) { if ($('peer-panel').open) $('peer-panel').close(); return; }
  computers = data.computers || [];
  const online = computers.filter(peer => peer.online).length;
  $('peer-count').textContent = online;
  $('peer-menu').setAttribute('aria-label', 'Pair devices · ' + online + ' available');
  $('local-pin').hidden = !data.invitation?.code;
  $('local-digits').textContent = data.invitation?.code?.replace(/(.{4})(.{4})/, '$1 $2') || '';
  $('peer-status').textContent = data.discovery === 'paused' ? 'Discovery is paused. Connect to a trusted private network.'
    : data.discovery === 'unavailable' ? 'Discovery is unavailable. Use the network address and pairing code to join in a browser.'
    : online ? online + (online === 1 ? ' computer available' : ' computers available')
    : 'Looking for computers… Open Voisin on another computer on this private network.';
  const next = JSON.stringify(computers);
  if (next !== signature) {
    signature = next;
    $('peer-list').replaceChildren(...computers.map(row));
    if (!computers.some(peer => peer.id === selected && peer.online)) {
      selected = undefined; $('peer-form').hidden = true; $('peer-pin').value = '';
    }
  }
}
$('peer-menu').onclick = () => {
  $('peer-feedback').textContent = '';
  $('peer-panel').showModal();
  if (computers.filter(peer => peer.online && !peer.paired).length === 1)
    select(computers.find(peer => peer.online && !peer.paired));
};
$('peer-close').onclick = () => $('peer-panel').close();
$('peer-panel').onclose = () => { selected = undefined; $('peer-form').hidden = true; $('peer-pin').value = ''; };
$('peer-form').onsubmit = async event => {
  event.preventDefault();
  if (pending || !selected) return;
  pending = true; $('peer-submit').disabled = true;
  const key = selected;
  try {
    await action(key, $('peer-favorite').checked ? 'favorite' : 'once', $('peer-pin').value);
    $('peer-feedback').textContent = 'Paired. Choose Open exchanges to share files.';
    selected = undefined; $('peer-form').hidden = true; $('peer-pin').value = '';
    await reload();
  } catch (error) { $('peer-feedback').textContent = error.message; }
  finally { pending = false; $('peer-submit').disabled = false; }
};
