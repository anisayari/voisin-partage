import path from 'node:path';
import { createReadStream } from 'node:fs';
import yazl from 'yazl';

export function archive(files, directory) {
  const zip = new yazl.ZipFile();
  const names = new Set();
  let input;
  let stopped = false;
  zip.on('error', error => zip.outputStream.destroy(error));
  for (const file of files) {
    const ext = path.extname(file.name);
    const base = path.basename(file.name, ext);
    let name = file.name;
    for (let n = 2; names.has(name.toLowerCase()); n++) name = base + ' (' + n + ')' + ext;
    names.add(name.toLowerCase());
    zip.addReadStreamLazy(name, { size: file.size, compress: false, mtime: new Date(file.date) }, cb => {
      if (stopped) return cb(new Error('Téléchargement interrompu.'));
      input = createReadStream(path.join(directory, file.id, 'contenu', file.name));
      input.on('error', error => zip.outputStream.destroy(error));
      cb(null, input);
    });
  }
  zip.outputStream.once('close', () => { stopped = true; input?.destroy(); });
  let size;
  zip.end({}, total => { size = total; });
  return { stream: zip.outputStream, size };
}
