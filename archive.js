import path from 'node:path';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { Transform } from 'node:stream';
import { storedPath } from './transfers.js';
import yazl from 'yazl';

// Track the next suffix per original name, including mixed-case repeats.
// Explicit names such as "photo (2).jpg" still occupy their own slot.
export function archiveNames(files) {
  const used = new Set();
  const next = new Map();
  const key = name => name.normalize('NFC').toLowerCase();
  return files.map(file => {
    const original = key(file.name);
    let name = file.name;
    if (used.has(original)) {
      const ext = path.extname(name);
      const base = path.basename(name, ext);
      let n = next.get(original) ?? 2;
      do { name = base + ' (' + n++ + ')' + ext; } while (used.has(key(name)));
      next.set(original, n);
    }
    used.add(key(name));
    return name;
  });
}

export function archive(files, directory) {
  const zip = new yazl.ZipFile();
  const names = archiveNames(files);
  let input;
  let stopped = false;
  zip.on('error', error => zip.outputStream.destroy(error));
  for (const [index, file] of files.entries()) {
    const name = names[index];
    zip.addReadStreamLazy(name, { size: file.size, compress: false, mtime: new Date(file.date) }, cb => {
      if (stopped) return cb(new Error('Download interrupted.'));
      storedPath(directory, file).then(target => {
        if (stopped) return cb(new Error('Download interrupted.'));
        input = createReadStream(target);
        input.on('error', error => zip.outputStream.destroy(error));
        if (!file.sha256) return cb(null, input);
        const hash = createHash('sha256');
        const checked = new Transform({
          transform(chunk, enc, done) { hash.update(chunk); done(null, chunk); },
          flush(done) {
            done(hash.digest('hex') === file.sha256 ? null : new Error('Stored file integrity check failed.'));
          }
        });
        checked.on('error', error => zip.outputStream.destroy(error));
        cb(null, input.pipe(checked));
      }).catch(error => zip.outputStream.destroy(error));
    });
  }
  zip.outputStream.once('close', () => { stopped = true; input?.destroy(); });
  let size;
  zip.end({}, total => { size = total; });
  return { stream: zip.outputStream, size };
}
