// Compare a copy chosen by the reader. Nothing here uploads a file, changes
// delivery permissions or persists the local result after closing the dialog.
export function createVerifier(session, sizeText) {
  const panel = document.getElementById('verification');
  const get = selector => panel.querySelector(selector);
  const picker = get('input');
  const meter = get('progress');
  const result = get('[role=status]');
  const button = get('#check-pick');
  let selected, operation;

  function message(text, state = 'neutral') {
    result.dataset.state = state;
    result.textContent = text;
  }

  function reset() {
    operation?.abort();
    operation = selected = undefined;
    picker.value = '';
    get('#check-name').textContent = get('#check-known').textContent = get('#check-actual').textContent = '';
    get('#check-measured').hidden = meter.hidden = true;
    message('');
  }

  function close() {
    if (panel.open) panel.close();
    reset();
  }

  function open(file) {
    reset();
    selected = { id:file.id, sha256:file.sha256, size:file.size, session:session() };
    get('#check-name').textContent = file.name + ' · ' + sizeText(file.size);
    get('#check-known').textContent = file.sha256;
    panel.querySelector('details').open = false;
    message('Choose a file saved on this device.');
    panel.showModal();
    button.focus();
  }

  button.onclick = () => picker.click();
  get('#check-close').onclick = close;
  panel.addEventListener('close', () => { if (!panel.open) reset(); });
  picker.onchange = async () => {
    const file = picker.files[0];
    picker.value = '';
    if (!selected || !file) return;
    operation?.abort();
    const expected = selected;
    const controller = operation = new AbortController();
    const valid = () => panel.open && operation === controller && expected.session === session();
    get('#check-actual').textContent = '';
    get('#check-measured').hidden = true;
    meter.hidden = true;
    if (file.size !== expected.size) {
      message('Different size · This is not a complete copy. Keep the shared file.', 'different');
      return;
    }
    message('Checking this copy on your device…');
    meter.value = 0;
    meter.max = Math.max(1, file.size);
    meter.hidden = false;
    try {
      const { digestFile } = await import('./upload.js');
      const digest = await digestFile(file, n => { if (valid()) meter.value = n; }, controller.signal);
      if (!valid()) return;
      get('#check-actual').textContent = digest;
      get('#check-measured').hidden = false;
      if (digest === expected.sha256) message('Match · Your copy has the same size and SHA-256 as the host record.', 'match');
      else message('Different contents · Keep the shared file and download a fresh copy.', 'different');
    } catch {
      if (valid()) message('Could not read this copy. Keep the shared file and try again.', 'different');
    } finally { if (valid()) meter.hidden = true; }
  };

  function update(files) {
    if (selected && (selected.session !== session() ||
        !files.some(file => file.id === selected.id && file.sha256 === selected.sha256 && file.size === selected.size))) close();
  }
  return { open, close, update };
}
