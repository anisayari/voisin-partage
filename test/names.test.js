import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, realpath, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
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

// Node 22.0 and 22.1 expose CRC-32 only via the gzip trailer.
const crc32 = zlib.crc32 ?? (bytes => {
  const gzip = zlib.gzipSync(bytes);
  return gzip.readUInt32LE(gzip.length - 8);
});

// These tiny, comment-free ZIPs use stored entries with a trailing descriptor.
// Follow the directory offsets so a matching string elsewhere cannot pass.
function extractStoredEntries(zip) {
  const end = zip.length - 22;
  assert.equal(zip.readUInt32LE(end), 0x06054b50);
  const count = zip.readUInt16LE(end + 10);
  let record = zip.readUInt32LE(end + 16);
  assert.equal(record + zip.readUInt32LE(end + 12), end);
  const entries = [];
  for (let i = 0; i < count; i++) {
    assert.equal(zip.readUInt32LE(record), 0x02014b50);
    assert.equal(zip.readUInt16LE(record + 10), 0, 'expected a stored entry');
    const size = zip.readUInt32LE(record + 24);
    assert.equal(zip.readUInt32LE(record + 20), size);
    const nameEnd = record + 46 + zip.readUInt16LE(record + 28);
    const name = zip.toString('utf8', record + 46, nameEnd);
    const local = zip.readUInt32LE(record + 42);
    assert.equal(zip.readUInt32LE(local), 0x04034b50);
    assert.ok(zip.readUInt16LE(local + 6) & 8, 'expected a data descriptor');
    assert.equal(zip.readUInt16LE(local + 8), 0);
    const localNameEnd = local + 30 + zip.readUInt16LE(local + 26);
    assert.equal(zip.toString('utf8', local + 30, localNameEnd), name);
    const start = localNameEnd + zip.readUInt16LE(local + 28);
    const data = zip.subarray(start, start + size);
    const checksum = crc32(data);
    assert.equal(checksum, zip.readUInt32LE(record + 16), 'directory CRC-32 for ' + name);
    assert.equal(zip.readUInt32LE(start + size), 0x08074b50);
    assert.equal(checksum, zip.readUInt32LE(start + size + 4), 'stream CRC-32 for ' + name);
    assert.equal(zip.readUInt32LE(start + size + 8), size);
    assert.equal(zip.readUInt32LE(start + size + 12), size);
    entries.push([name, data]);
    record = nameEnd + zip.readUInt16LE(record + 30) + zip.readUInt16LE(record + 32);
  }
  assert.equal(record, end);
  return entries;
}

test('streamed ZIP extracts each payload under its numbered name with matching CRC-32', async t => {
  const directory = await mkdtemp(path.join(await realpath(os.tmpdir()), 'voisin-filenames-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const items = files(['trip.txt', 'TRIP.txt', 'trip (2).txt', 'Été-📷.bin']);
  const expected = [
    ['trip.txt', Buffer.from('receipt-0')],
    ['TRIP (2).txt', Buffer.from('Un été à la mer')],
    ['trip (2) (2).txt', Buffer.alloc(0)],
    ['Été-📷.bin', Buffer.from([0, 255, 0x50, 0x4b, 3, 4, 0])]
  ];
  for (const [index, file] of items.entries()) {
    const data = expected[index][1];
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
  assert.deepEqual(extractStoredEntries(result), expected);

  const damaged = Buffer.from(result);
  damaged[damaged.indexOf(expected[0][1])] ^= 1;
  assert.throws(() => extractStoredEntries(damaged), /CRC-32/);
});
