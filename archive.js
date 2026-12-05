import path from 'node:path';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { Transform } from 'node:stream';
import { storedPath } from './transfers.js';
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
