import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

// Use the browser module unchanged except for its two server-side import aliases.
const code = (await readFile(new URL('../public/upload.js', import.meta.url), 'utf8'))
  .replace('./hash/sha2.js', import.meta.resolve('@noble/hashes/sha2.js'))
  .replace('./hash/utils.js', import.meta.resolve('@noble/hashes/utils.js'));
const client = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const block = 2 * 1024 * 1024;
const session = randomUUID(), recipient = randomUUID();
const wait = () => {};

test('checking a saved file streams locally, stops on cancellation and never touches fetch', async t => {
  const net = t.mock.method(globalThis, 'fetch', () => { throw new Error('No requests allowed'); });
  const bytes = randomBytes(2 * block + 7);
  const sizes = [], progress = [];
  const file = {
    size:bytes.length,
    slice(start, end) { sizes.push(end - start); return new Blob([bytes.subarray(start, end)]); },
    arrayBuffer() { assert.fail('Do not read the entire file'); },
  };
  assert.equal(await client.digestFile(file, n => progress.push(n)), sha(bytes));
  assert.deepEqual(sizes, [block,block,7]);
  assert.equal(progress.at(-1), file.size);
  assert.equal(await client.digestFile(new Blob([])), sha(''));
  const signal = new AbortController();
  await assert.rejects(client.digestFile(file, loaded => {
    if (loaded === block) signal.abort();
  }, signal.signal), { name:'AbortError' });
  assert.equal(sizes.length, 4);
  assert.equal(net.mock.callCount(), 0);
});

test('each block is bound to the exact source even after pausing and resuming in the same tab', async t => {
  const data = randomBytes(block + 100);
  const job = { file:new File([data], 'photo.png'), session, recipient, exchange:randomUUID() };
  const id = randomUUID();
  const controller = new AbortController();
  const sent = [];
  const full = sha(data);
  t.mock.method(globalThis, 'fetch', async (url, {headers:h,body}) => {
    assert.equal(url, '/api/transfer');
    sent.push({ h, body });
    return Response.json({ id, offset:sent.length === 1 ? block : data.length, done:sent.length === 2, sha256:full });
  });
  const error = new Error('Pause');
  await assert.rejects(client.upload(job, (n, final) => {
    if (n === block && !final) controller.abort(error);
  }, controller.signal), e => e === error);
  assert.equal(sent.length, 1);
  assert.equal(job.offset, block);
  assert.equal(job.id, id);
  await client.upload(job, wait);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].h['X-Voisin-Offset'], String(block));
  assert.equal(sent[0].h['X-Voisin-Transfer'], sent[1].h['X-Voisin-Transfer']);
  for (const {h,body} of sent) {
    assert.equal(h['X-Voisin-Expected-SHA256'], full);
    assert.equal(h['X-Voisin-Chunk-SHA256'], sha(body));
    assert.equal(h['X-Voisin-Session'], session);
    assert.equal(h['X-Voisin-Recipient'], recipient);
  }
  assert.equal(sent[1].h['X-Voisin-File-SHA256'], full);
});

test('reselection proves the whole file first and sends only the missing suffix with the original name', async t => {
  const data = randomBytes(block + 5), full = sha(data);
  const resume = { id:randomUUID(), name:'original.bin', size:data.length, offset:block, recipient };
  const file = new File([data], 'renamed.bin');
  const job = {file, session, recipient, resume};
  const key = sha('key'), exchange = randomUUID();
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (url, { headers:h, body }) => {
    requests++;
    assert.equal(h['X-Voisin-Session'], session);
    assert.equal(h['X-Voisin-Recipient'], recipient);
    assert.equal(h['X-Voisin-Offset'], String(block));
    if (requests === 1) {
      assert.equal(url, '/api/transfer/resume');
      assert.equal(h['X-Voisin-Partial'], resume.id);
      assert.equal(h['X-Voisin-SHA256'], full);
      assert.equal(body, undefined);
      return Response.json({ ...resume, key, exchange });
    }
    assert.equal(url, '/api/transfer');
    assert.equal(h['X-Voisin-Name'], 'original.bin');
    assert.equal(h['X-Voisin-Transfer'], key);
    assert.equal(h['X-Voisin-Exchange'], exchange);
    assert.equal(h['X-Voisin-Expected-SHA256'], full);
    assert.deepEqual(Buffer.from(body), data.subarray(block));
    return Response.json({id:resume.id, offset:data.length, done:true, sha256:full});
  });
  await client.upload(job, wait);
  assert.equal(requests, 2);
});

test('unconfirmed recovery never falls back to a new upload or a wider audience', async t => {
  const file = new File(['abcDEF'], 'a.txt');
  const resume = {id:randomUUID(), name:'old.txt', size:file.size, recipient, offset:3};
  let requests = 0, patch;
  t.mock.method(globalThis, 'fetch', async (url) => {
    requests++;
    if (url !== '/api/transfer/resume') return Response.json({error:'Wrong route'}, {status:400});
    return Response.json({ ...resume, key:sha('transfer'), exchange:randomUUID(), ...patch });
  });
  for (patch of [{id:randomUUID()}, {name:'other'}, {size:4}, {recipient:undefined}, {offset:0}, {key:null}]) {
    const job = {file, session, recipient, resume};
    await assert.rejects(client.upload(job, wait), /confirm/i);
    assert.equal(job.key, undefined);
  }
  assert.equal(requests,6);
});

test('empty files still receive one exact receipt, a conflicting final receipt is an error', async t => {
  const empty = {file:new File([], 'empty.txt'), session, recipient, exchange:randomUUID()};
  const id = randomUUID();
  let receipts = 0;
  t.mock.method(globalThis, 'fetch', async (url, {headers:h,body}) => {
    receipts++;
    assert.equal(h['X-Voisin-Expected-SHA256'], sha(''));
    assert.equal(h['X-Voisin-File-SHA256'], sha(''));
    assert.equal(body.length, 0);
    return Response.json({ id, offset:0, done:true, sha256:receipts === 1 ? sha('') : sha('wrong') });
  });
  await client.upload({...empty}, wait);
  await assert.rejects(client.upload({...empty}, wait), /verification/i);
  assert.equal(receipts,2);
});
