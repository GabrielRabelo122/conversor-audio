import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createServer } from '../server.js';
import { parseDriveLink, fileNameFrom } from '../lib/drive.js';
import { fixture, tmpDir, waitFor } from './helpers.js';

const ID = '1AbCdEfGhIjKlMnOpQrStUvWxYz012345';

test('reconhece os formatos de link do Drive', () => {
  for (const u of [
    `https://drive.google.com/file/d/${ID}/view?usp=sharing`, `https://drive.google.com/file/u/1/d/${ID}/view`,
    `https://drive.google.com/open?id=${ID}`, `https://drive.google.com/uc?export=download&id=${ID}`,
    `drive.google.com/file/d/${ID}`, `https://drive.usercontent.google.com/download?id=${ID}`,
  ]) assert.equal(parseDriveLink(u).id, ID, u);
  assert.equal(parseDriveLink(`https://drive.google.com/file/d/${ID}/view?resourcekey=0-abc_D`).resourceKey, '0-abc_D');
});

test('recusa pastas, documentos e outros sites', () => {
  assert.throws(() => parseDriveLink(`https://drive.google.com/drive/folders/${ID}`), /pasta/);
  assert.throws(() => parseDriveLink(`https://docs.google.com/document/d/${ID}/edit`), /documento/);
  for (const u of ['', 'oi', `https://evil.example/file/d/${ID}`, `https://drive.google.com.evil.example/file/d/${ID}`, 'http://127.0.0.1/?id=1234567890']) {
    assert.throws(() => parseDriveLink(u), /não é um link/, u);
  }
});

test('nome do arquivo com acentos', () => {
  assert.equal(fileNameFrom("attachment; filename=\"x.mp3\"; filename*=UTF-8''Prega%C3%A7%C3%A3o.mp3"), 'Pregação.mp3');
  assert.equal(fileNameFrom(`attachment; filename="${Buffer.from('Pregação.mp3').toString('latin1')}"`), 'Pregação.mp3');
});

// Drive de mentira: `handler` decide a resposta de cada pedido.
async function withDrive(handler, fn) {
  const drive = http.createServer(handler);
  await new Promise((r) => drive.listen(0, '127.0.0.1', r));
  const srv = createServer({ workspace: tmpDir(), port: 0, driveBase: `http://127.0.0.1:${drive.address().port}` });
  await new Promise((r) => srv.server.once('listening', r));
  const base = `http://127.0.0.1:${srv.server.address().port}`;
  const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const start = async () => (await (await post('/api/imports', { url: `https://drive.google.com/file/d/${ID}/view` })).json()).import;
  const get = async (id) => (await (await fetch(`${base}/api/imports/${id}`)).json()).import;
  const finish = async () => {
    const { id } = await start();
    return waitFor(async () => { const i = await get(id); return i.status === 'downloading' ? null : i; }, { timeoutMs: 20000 });
  };
  try {
    await fn({ base, post, start, get, finish, srv });
  } finally {
    await srv.close();
    drive.closeAllConnections();
    drive.close();
  }
}

const audio = fs.readFileSync(fixture('src.mp3'));
const HEAD = { 'Content-Type': 'audio/mpeg', 'Content-Disposition': "attachment; filename*=UTF-8''Prega%C3%A7%C3%A3o.mp3" };

test('baixa, retoma após queda da conexão e converte', async () => {
  const ranges = [];
  await withDrive((req, res) => {
    ranges.push(req.headers.range);
    if (ranges.length === 1) {
      res.writeHead(200, { ...HEAD, 'Content-Length': audio.length });
      res.write(audio.subarray(0, 500_000), () => setTimeout(() => res.destroy(), 100));
      return;
    }
    const from = Number(/bytes=(\d+)-/.exec(req.headers.range)[1]);
    res.writeHead(206, { ...HEAD, 'Content-Length': audio.length - from, 'Content-Range': `bytes ${from}-${audio.length - 1}/${audio.length}` });
    res.end(audio.subarray(from));
  }, async ({ base, post, finish, srv }) => {
    const imp = await finish();
    assert.equal(imp.status, 'done', imp.error);
    assert.equal(ranges.length, 2);
    assert.match(ranges[1], /^bytes=\d+-$/);
    assert.equal(imp.file.name, 'Pregação.mp3');
    assert.ok(audio.equals(fs.readFileSync(srv.store.files.get(imp.file.id).inputPath)), 'arquivo idêntico ao original');
    const { peaks } = await (await fetch(`${base}/api/files/${imp.file.id}/peaks`)).json();
    assert.ok(peaks.length > 300 && peaks.length <= 1200 && Math.max(...peaks) === 100 && Math.min(...peaks) >= 0, `picos: ${peaks.length}`);
    const { job } = await (await post('/api/jobs', { fileId: imp.file.id, settings: { format: 'opus', quality: 'compact' } })).json();
    const done = await waitFor(async () => {
      const j = (await (await fetch(`${base}/api/jobs/${job.id}`)).json()).job;
      return ['done', 'error'].includes(j.status) ? j : null;
    });
    assert.equal(done.status, 'done');
    assert.equal(done.outputName, 'Pregação (convertido).opus');
  });
});

for (const [name, handler, re] of [
  ['privado (vai para o login)', (q, r) => { r.writeHead(302, { Location: 'https://accounts.google.com/ServiceLogin' }); r.end(); }, /Qualquer pessoa com o link/],
  ['inexistente', (q, r) => { r.writeHead(404); r.end(); }, /não encontrado/],
  ['cota excedida', (q, r) => { r.writeHead(200, { 'Content-Type': 'text/html' }); r.end('<title>Google Drive - Quota exceeded</title>'); }, /excesso de downloads/],
  ['não é áudio', (q, r) => { r.writeHead(200, { 'Content-Disposition': 'attachment; filename="a.pdf"' }); r.end('nada de áudio'); }, /áudio válido/],
  ['grande demais', (q, r) => { r.writeHead(200, { ...HEAD, 'Content-Length': 5 * 1024 ** 3 }); r.write('x'); }, /limite/],
]) {
  test(`erro claro: ${name}`, async () => {
    await withDrive(handler, async ({ finish, srv }) => {
      const imp = await finish();
      assert.equal(imp.status, 'error');
      assert.match(imp.error, re);
      assert.equal(srv.store.files.size, 0);
    });
  });
}

test('vídeo sem som: aceito só com anyMedia, entregue por partes e apagado', async () => {
  const body = Buffer.from('conteúdo sem faixa de áudio');
  await withDrive((q, r) => { r.writeHead(200, { 'Content-Disposition': 'attachment; filename="v.mp4"', 'Content-Length': body.length }); r.end(body); }, async ({ base, post, get, srv }) => {
    const { id } = (await (await post('/api/imports', { url: `https://drive.google.com/file/d/${ID}/view`, anyMedia: true })).json()).import;
    const imp = await waitFor(async () => { const i = await get(id); return i.status === 'downloading' ? null : i; });
    assert.equal(imp.status, 'done', imp.error);
    const part = await fetch(`${base}/api/files/${id}/audio`, { headers: { Range: 'bytes=3-9' } });
    assert.equal(part.status, 206);
    assert.ok(body.subarray(3, 10).equals(Buffer.from(await part.arrayBuffer())));
    assert.equal((await post('/api/jobs', { fileId: id, settings: { format: 'mp3' } })).status, 422);
    await fetch(`${base}/api/imports/${id}`, { method: 'DELETE' });
    assert.equal(srv.store.files.size, 0);
  });
});

test('cancelar interrompe o download', async () => {
  let closed = false;
  await withDrive((req, res) => {
    res.on('close', () => { closed = true; });
    res.writeHead(200, { ...HEAD, 'Content-Length': audio.length });
    res.write(audio.subarray(0, 100_000));
  }, async ({ base, start, get }) => {
    const { id } = await start();
    await waitFor(async () => (await get(id)).received > 0);
    assert.equal((await fetch(`${base}/api/imports/${id}`, { method: 'DELETE' })).status, 200);
    await waitFor(() => closed, { timeoutMs: 5000 });
    assert.equal((await fetch(`${base}/api/imports/${id}`)).status, 404);
  });
});
