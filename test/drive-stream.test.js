// O navegador recebe o arquivo do Drive enquanto o servidor ainda está baixando.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { createServer } from '../server.js';
import { fetchDriveFile } from '../public/video/drive-link.js';

const MB = 1024 * 1024;
const listen = (s) => new Promise((r) => (s.listening ? r() : s.once('listening', r)));

/** Drive que entrega 8 MB a cada 150 ms. breakAt: corta a conexão uma vez nesse ponto. */
async function world(size, { breakAt } = {}) {
  const data = crypto.randomBytes(size);
  let broke = false;
  const drive = http.createServer((req, res) => {
    const from = Number(/bytes=(\d+)-/.exec(req.headers.range || '')?.[1] || 0);
    res.writeHead(from ? 206 : 200, {
      'Content-Type': 'video/mp4', 'Content-Length': size - from, 'Content-Disposition': 'attachment; filename="Culto.mp4"', 'Accept-Ranges': 'bytes',
      ...(from ? { 'Content-Range': `bytes ${from}-${size - 1}/${size}` } : {}),
    });
    let at = from;
    const step = () => {
      if (res.destroyed) return;
      if (breakAt && !broke && at >= breakAt) { broke = true; res.destroy(); return; }
      res.write(data.subarray(at, at + 8 * MB));
      at += 8 * MB;
      if (at >= size) res.end(); else setTimeout(step, 150);
    };
    step();
  }).listen(0, '127.0.0.1');
  await listen(drive);
  const srv = createServer({ driveBase: `http://127.0.0.1:${drive.address().port}` });
  await listen(srv.server);
  const base = `http://127.0.0.1:${srv.server.address().port}`;
  const real = globalThis.fetch;
  const early = [];
  let done = false;
  globalThis.fetch = async (url, opts) => {
    const res = await real(String(url).startsWith('/') ? base + url : url, opts);
    if (/\/data$/.test(url)) early.push(!done);
    else if (/imports\/[^/]+$/.test(url) && opts?.method !== 'DELETE') done ||= (await res.clone().json()).import?.status === 'done';
    return res;
  };
  return { data, base, early, srv, async close() { globalThis.fetch = real; await srv.close(); drive.closeAllConnections(); drive.close(); } };
}

for (const [label, opts] of [['sem falhas', {}], ['com queda no meio', { breakAt: 40 * MB }]]) {
  test(`partes chegam antes de o servidor terminar, e o arquivo sai idêntico (${label})`, async () => {
    const w = await world(90 * MB + 12345, opts);
    try {
      const seen = [];
      const file = await fetchDriveFile('https://drive.google.com/file/d/arquivo_publico_1/view', { signal: new AbortController().signal, onProgress: (t, f) => seen.push(f) });
      assert.equal(file.name, 'Culto.mp4');
      const hash = (b) => crypto.createHash('sha256').update(b).digest('hex');
      assert.equal(hash(Buffer.from(await file.arrayBuffer())), hash(w.data));
      assert.ok(w.early.filter(Boolean).length >= 5, `partes adiantadas: ${w.early.filter(Boolean).length} de ${w.early.length}`);
      assert.ok(seen.every((f, i) => f == null || i === 0 || seen[i - 1] == null || f >= seen[i - 1]), 'progresso nunca volta');
    } finally { await w.close(); }
  });
}

test('pedaço que ainda não chegou, intervalo inválido e id desconhecido', async () => {
  const w = await world(40 * MB);
  try {
    const post = await fetch('/api/imports', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: 'https://drive.google.com/file/d/arquivo_publico_1/view', anyMedia: true }) });
    const { import: imp } = await post.json();
    const get = (range, id = imp.id) => fetch(`/api/imports/${id}/data`, { headers: range ? { Range: range } : {} }).then((r) => r.status);
    assert.equal(await get(`bytes=0-${40 * MB - 1}`), 503);
    assert.ok([400, 503].includes(await get('bytes=9-2')));
    assert.ok([400, 503].includes(await get(null)));
    assert.equal(await get('bytes=0-1', crypto.randomUUID()), 404);
    await fetch(`/api/imports/${imp.id}`, { method: 'DELETE' });
  } finally { await w.close(); }
});
