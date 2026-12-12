import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, realpath, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { archive, archiveNames } from '../archive.js';
import { safeFilename } from '../server.js';

const safe = name => safeFilename(encodeURIComponent(name));
const files = names => names.map(name => ({ name }));

test('file names preserve an ordinary extension at the UTF-8 byte limit', () => {
  for (const ext of ['.jpg', '.tar', '.Résumé', '']) {
    const original = 'Été-📷'.repeat(90) + ext;
    const value = safe(original);
    assert.ok(value.endsWith(ext));
    assert.ok(Buffer.byteLength(value) <= 240);
    assert.ok(value.isWellFormed());
    assert.equal(safe(value), value);
  }
  assert.equal(safe('report.pdf'), 'report.pdf');
  assert.equal(safe('CON.txt'), '_CON.txt');
});

test('truncated stems are valid after a restart', () => {
  for (const original of ['x' + '.'.repeat(240) + 'abc', 'aux' + ' '.repeat(240) + 'x.pdf',
    ' '.repeat(260) + 'y.png', '.'.repeat(260) + 'z']) {
    const value = safe(original);
    assert.equal(safe(value), value);
    assert.doesNotMatch(value, /[. ]$/);
  }
});

test('ZIP handles case, explicit numbers, extensionless files and Unicode normalization', () => {
  const names = ['Image.JPG', 'image (2).jpg', 'image.jpg', 'IMAGE.jpg', '.note', '.note',
    'Été', 'E\u0301te\u0301', 'A.tar.gz', 'A.tar.gz'];
  assert.deepEqual(archiveNames(files(names)), ['Image.JPG', 'image (2).jpg',
    'image (3).jpg', 'IMAGE (4).jpg', '.note', '.note (2)', 'Été', 'E\u0301te\u0301 (2)', 'A.tar.gz', 'A.tar (2).gz']);
});

test('ZIP sequences stay unique for large camera batches', () => {
  const names = archiveNames(files(Array(10000).fill('image.jpeg')));
  assert.equal(new Set(names).size, 10000);
  assert.equal(names.at(-1), 'image (10000).jpeg');
});

test('streamed ZIP preserves each file and its announced byte count', async t => {
  const directory = await mkdtemp(path.join(await realpath(os.tmpdir()), 'voisin-filenames-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const items = files(['trip.txt', 'TRIP.txt', 'trip (2).txt']);
  for (const [index, file] of items.entries()) {
    const data = Buffer.from('receipt-' + index);
    Object.assign(file, { id: randomUUID(), date: new Date().toISOString(), size: data.length });
    const folder = path.join(directory, file.id, 'contenu');
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, file.name), data);
  }
  const { stream, size } = archive(items, directory);
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  const result = Buffer.concat(chunks);
  assert.equal(size, result.length);
  for (const name of ['trip.txt', 'TRIP (2).txt', 'trip (2) (2).txt']) assert.ok(result.includes(name));
  for (let i = 0; i < items.length; i++) assert.ok(result.includes('receipt-' + i));
});
