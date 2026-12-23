// A resume keeps the original audience, not the current "New files" selection.
export const marker = id => id.slice(0, 8) + (id.length >= 12 ? ' · ' + id.slice(-4) : '');
export const duration = minutes => minutes ? 'up to ' + (minutes === '1440' ? '24 hours' : minutes + ' min') + ' after upload' : 'until removed or access ends';
export function transferAudience(recipient) {
  return recipient ? 'Host + session ' + marker(recipient)
    : 'All paired devices, including future guests';
}

export function confirmResume(name, recipient, minutes) {
  if (recipient && location.hostname !== '127.0.0.1') return true;
  return confirm('Finish sharing “' + name + '” with ' +
    (recipient ? transferAudience(recipient) : 'all paired devices, including future guests') +
    ' · ' + duration(minutes) + '?');
}

// Only a session-bound cursor is recovered. The original source has to be
// explicitly selected and proven again; no local path or file handle is stored.
export function createRecovery({ session, available, queue, notice, refresh, sizeText }) {
  const section = document.getElementById('unfinished');
  const list = section.querySelector('ul');
  const picker = section.querySelector('input');
  let selected;
  const rows = new Map();

  function label(text, name) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = text;
    button.setAttribute('aria-label', text + ' · ' + name);
    return button;
  }

  function clear() {
    section.hidden = true;
    rows.clear();
    list.replaceChildren();
    selected = null;
    picker.value = '';
  }

  async function discard(record, button) {
    const owner = session();
    if (!confirm('Discard the unfinished copy of “' + record.name + '” on the host? The original will stay on your device.')) return;
    button.disabled = true;
    try {
      const { partialHeaders } = await import('./upload.js');
      if (session() !== owner) return;
      const response = await fetch('/api/transfer/cancel', {
        method:'POST', headers:partialHeaders(record, owner), signal:AbortSignal.timeout(15000),
      });
      const result = await response.json();
      if (session() !== owner) return;
      if (!response.ok || !result.cancelled || result.id !== record.id) throw new Error();
      notice('Unfinished copy discarded. The original was not changed.');
      await refresh();
    } catch {
      if (session() === owner) notice('Discard not confirmed. Check unfinished transfers before trying again.');
    } finally { button.disabled = false; }
  }

  function create(record) {
    const row = document.createElement('li');
    const info = document.createElement('div'), title = document.createElement('strong');
    const progress = document.createElement('small'), audience = document.createElement('small');
    const actions = document.createElement('div');
    actions.className = 'resume-actions';
    title.textContent = record.name;
    audience.textContent = transferAudience(record.recipient) + ' · ' + duration(record.minutes);
    const choose = label('Choose original', record.name);
    const remove = label('Discard', record.name);
    choose.className = 'secondary';
    remove.className = 'remove';
    const view = { row, progress, choose, record };
    choose.onclick = () => {
      selected = { record:view.record, owner:session() };
      picker.click();
    };
    remove.onclick = () => discard(view.record, remove);
    info.append(title, progress, audience);
    actions.append(choose, remove);
    row.append(info, actions);
    list.append(row);
    rows.set(record.id, view);
    return view;
  }

  picker.onchange = () => {
    const file = picker.files[0];
    picker.value = '';
    const choice = selected;
    selected = null;
    if (!choice || !file) return;
    const { record, owner } = choice;
    const recipient = record.recipient || '';
    if (session() !== owner || !available(recipient) || rows.get(record.id)?.record.offset !== record.offset) {
      notice('The transfer changed. Check the recipient and choose the file again.');
      return;
    }
    if (file.size !== record.size) {
      notice('Different size. Select the original file to resume.');
      return;
    }
    if (!confirmResume(record.name, recipient, record.minutes)) return;
    queue([{ file, resume:record, session:owner, recipient, minutes:record.minutes }]);
  };

  function update(records, hidden) {
    const visible = records.filter(record => !hidden.has(record.id));
    for (const [id, value] of rows) {
      if (!visible.some(record => record.id === id)) {
        value.row.remove();
        rows.delete(id);
      }
    }
    for (const record of visible) {
      const view = rows.get(record.id) || create(record);
      view.record = record;
      const minutes = Math.max(1, Math.ceil(record.secondsLeft / 60));
      const text = sizeText(record.offset) + ' of ' + sizeText(record.size) +
        ' received · ' + (minutes === 1 ? 'less than a minute left' : 'about ' + minutes + ' min left');
      if (view.progress.textContent !== text) view.progress.textContent = text;
      view.choose.disabled = !available(record.recipient || '');
    }
    section.hidden = !visible.length;
  }
  return { clear, update };
}
