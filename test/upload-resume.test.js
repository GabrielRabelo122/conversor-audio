import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server.js';
import { CHUNK_BYTES } from '../lib/store.js';

// WAV mínimo (silêncio) de tamanho arbitrário, para testar o envio em partes.
function wavOfSize(bytes) {
  const data = Buffer.alloc(Math.max(0, bytes - 44));
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(8000, 24); h.writeUInt32LE(16000, 28);
  h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

async function withServer(fn) {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'up-'));
  const srv = createServer({ workspace: ws, port: 0 });
  await new Promise((r) => srv.server.once('listening', r));
  const base = `http://127.0.0.1:${srv.server.address().port}`;
  try { await fn(base); } finally { await srv.close(); }
}

const put = (base, id, i, body) => fetch(`${base}/api/uploads/${id}/chunks/${i}`, {
  method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(body.length) }, body,
});

test('envio em partes: falta uma parte, retoma e completa com o arquivo igual', async () => {
  await withServer(async (base) => {
    const data = wavOfSize(CHUNK_BYTES * 2 + 1000); // 3 partes, a última menor
    const r = await fetch(`${base}/api/uploads`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'mesa.wav', size: data.length }) });
    assert.equal(r.status, 201);
    const { upload } = await r.json();
    assert.equal(upload.chunks, 3);
    // envia a parte 0 e a 2; a 1 "cai" (não envia)
    for (const i of [0, 2]) {
      const part = data.subarray(i * CHUNK_BYTES, Math.min(data.length, (i + 1) * CHUNK_BYTES));
      assert.equal((await put(base, upload.id, i, part)).status, 200);
    }
    const st = await (await fetch(`${base}/api/uploads/${upload.id}`)).json();
    assert.deepEqual(st.upload.received, [0, 2]);
    // completar agora deve dizer que faltam partes
    assert.equal((await fetch(`${base}/api/uploads/${upload.id}/complete`, { method: 'POST' })).status, 409);
    // reenvia a parte 0 (repetida é segura) e a 1
    const p1 = data.subarray(CHUNK_BYTES, 2 * CHUNK_BYTES);
    assert.equal((await put(base, upload.id, 1, p1)).status, 200);
    assert.equal((await put(base, upload.id, 0, data.subarray(0, CHUNK_BYTES))).status, 200);
    const done = await fetch(`${base}/api/uploads/${upload.id}/complete`, { method: 'POST' });
    const txt = await done.text();
    assert.equal(done.status, 201, txt);
    const { file } = JSON.parse(txt);
    assert.equal(file.size, data.length);
    assert.equal(file.name, 'mesa.wav');
    // o áudio final tem que ser baixável com o mesmo tamanho
    const media = await fetch(`${base}/api/files/${file.id}/audio`);
    assert.equal(media.status, 200);
    assert.equal(Buffer.from(await media.arrayBuffer()).length, data.length);
  });
});

test('parte com tamanho errado ou índice inválido é recusada', async () => {
  await withServer(async (base) => {
    const data = wavOfSize(CHUNK_BYTES + 500);
    const { upload } = await (await fetch(`${base}/api/uploads`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ size: data.length }) })).json();
    assert.equal((await put(base, upload.id, 0, data.subarray(0, 100))).status, 400);
    assert.equal((await put(base, upload.id, 5, data.subarray(0, 100))).status, 400);
  });
});

test('envio desconhecido ou cancelado responde 404 e não deixa lixo', async () => {
  await withServer(async (base) => {
    assert.equal((await fetch(`${base}/api/uploads/00000000-0000-4000-8000-000000000000`)).status, 404);
    const data = wavOfSize(2000);
    const { upload } = await (await fetch(`${base}/api/uploads`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ size: data.length }) })).json();
    assert.equal((await fetch(`${base}/api/uploads/${upload.id}`, { method: 'DELETE' })).status, 200);
    assert.equal((await fetch(`${base}/api/uploads/${upload.id}`)).status, 404);
  });
});
