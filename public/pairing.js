const $ = id => document.getElementById(id);
let computers = [], local = '', selected, signature, pending = false;

const label = peer => peer.name + ' · ' + (peer.mark || 'unknown');
function stamp(peer) {
  if (!peer?.online || !peer.name || !local || !peer.address ||
    !/^[A-Z]{4}-[A-Z]{4}$/.test(peer.mark || '') ||
    computers.some(other => other.id !== peer.id && other.mark === peer.mark)) return null;
  return JSON.stringify([local, peer.id, peer.name, peer.address, peer.mark]);
}
function clearSelection() {
  selected = undefined;
  $('peer-form').hidden = true;
  $('peer-matches').checked = false;
  $('peer-pin').value = '';
  $('peer-favorite').checked = false;
}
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
  if (pending) return;
  clearSelection();
  const identity = stamp(peer);
  if (!identity) {
    $('peer-feedback').textContent = 'No unique pair mark. Check both desktop versions and the connection. For a temporary browser guest, use the host address and code.';
    return;
  }
  selected = { key: peer.id, identity, label: label(peer) };
  $('compare-remote').textContent = peer.name;
  $('compare-local').textContent = local;
  $('compare-mark').textContent = peer.mark;
  $('peer-label').textContent = 'Pairing code from ' + peer.name;
  $('peer-form').hidden = false;
  $('peer-pin').value = '';
  $('peer-favorite').checked = peer.favorite;
  $('peer-feedback').textContent = '';
  $('peer-matches').focus();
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
  if (peer.mark) info.append(element('small', 'Pair mark: ' + peer.mark, 'mark'));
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
    if (!confirm('Forget ' + label(peer) + ' and revoke its access to this computer?')) return;
    await action(peer.id, 'forget');
    $('peer-feedback').textContent = 'Pairing removed here. Reconnecting this computer requires pairing again. Saved downloads remain.';
    await reload();
  }, 'remove'));
  for (const action of actions.children) action.setAttribute('aria-label', action.textContent + ' · ' + label(peer));
  li.append(info, actions);
  return li;
}
async function reload() {
  const res = await fetch('/api/state', { cache:'no-store', signal:AbortSignal.timeout?.(10000) });
  if (!res.ok) throw new Error('Cannot confirm the current device list.');
  updatePeers(await res.json());
}
export function updatePeers(data) {
  $('peer-menu').hidden = !data.onPC;
  if (!data.onPC) {
    clearSelection();
    computers = [];
    local = '';
    signature = undefined;
    if ($('peer-panel').open) $('peer-panel').close();
    return;
  }
  computers = data.computers || [];
  local = data.computerName || '';
  $('local-machine').textContent = local || 'Name unavailable';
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
  }
  if (selected && stamp(computers.find(peer => peer.id === selected.key)) !== selected.identity) {
    const active = $('peer-form').contains(document.activeElement);
    clearSelection();
    $('peer-feedback').textContent = 'The selected computer changed or went offline. Select it again and compare both screens.';
    if (active) $('peer-close').focus();
  }
}
$('peer-menu').onclick = () => {
  $('peer-feedback').textContent = '';
  $('peer-panel').showModal();
};
$('peer-close').onclick = () => $('peer-panel').close();
$('peer-panel').onclose = clearSelection;
$('peer-form').onsubmit = async event => {
  event.preventDefault();
  if (pending || !selected || !$('peer-form').reportValidity()) return;
  pending = true; $('peer-submit').disabled = true;
  const target = selected;
  const favorite = $('peer-favorite').checked;
  const pin = $('peer-pin').value;
  try {
    // Refresh just before dispatch. A changed destination, choice, code
    // or dismissed form must never silently select another computer.
    await reload();
    if (selected !== target || !$('peer-panel').open) return;
    if (!$('peer-matches').checked || $('peer-favorite').checked !== favorite || $('peer-pin').value !== pin) {
      $('peer-feedback').textContent = 'Your choice changed. Review it before pairing.';
      return;
    }
    await action(target.key, favorite ? 'favorite' : 'once', pin);
    clearSelection();
    $('peer-feedback').textContent = target.label + (favorite ? ' saved as favorite.' : ' paired for this session.') + ' Choose Open exchanges to share files.';
    if ($('peer-panel').open) $('peer-close').focus();
    try { await reload(); }
    catch { $('peer-feedback').textContent += ' The list could not be refreshed.'; }
  } catch (error) {
    $('peer-matches').checked = false;
    $('peer-pin').value = '';
    $('peer-feedback').textContent = error.message + ' Check the device list before retrying.';
  }
  finally { pending = false; $('peer-submit').disabled = false; }
};
