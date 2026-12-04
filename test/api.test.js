import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createServer } from '../server.js';
import { fixture, tmpDir, ffprobeInfo, waitFor } from './helpers.js';
import { MB } from '../shared/planner.js';

let srv;
let base;
const dl = tmpDir('conv-dl-');

before(async () => {
  srv = createServer({ workspace: tmpDir('conv-ws-'), port: 0, host: '127.0.0.1' });
  await new Promise((r) => srv.server.listening ? r() : srv.server.once('listening', r));
  base = `http://127.0.0.1:${srv.server.address().port}`;
});

after(async () => {
  await srv.close();
});

async function upload(file, name = path.basename(file)) {
  const body = fs.readFileSync(file);
  const res = await fetch(`${base}/api/files`, {
    method: 'POST',
    headers: { 'X-File-Name': encodeURIComponent(name), 'Content-Type': 'application/octet-stream' },
    body,
  });
  assert.equal(res.status, 201, await res.clone().text());
  return (await res.json()).file;
}

async function convert(fileId, settings) {
  const res = await fetch(`${base}/api/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fileId, settings }),
  });
  assert.equal(res.status, 201, await res.clone().text());
  const { job } = await res.json();
  const done = await waitFor(async () => {
    const r = await fetch(`${base}/api/jobs/${job.id}`);
    const { job: j } = await r.json();
    if (j.status === 'error') throw new Error(`job falhou: ${j.error}`);
    return j.status === 'done' ? j : null;
  });
  return done;
}

async function download(jobId, filename) {
  const res = await fetch(`${base}/api/jobs/${jobId}/download`);
  assert.equal(res.status, 200);
  const out = path.join(dl, filename);
  fs.writeFileSync(out, Buffer.from(await res.arrayBuffer()));
  return { out, disposition: res.headers.get('content-disposition') };
}

test('health reporta FFmpeg disponível', async () => {
  const res = await fetch(`${base}/api/health`);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.match(body.version, /\d/);
});

test('upload extrai metadados completos (duração, taxa, codec, canais, capa, tags)', async () => {
  const f = await upload(fixture('src.mp3'));
  assert.equal(f.meta.codec, 'mp3');
  assert.equal(f.meta.channels, 2);
  assert.equal(f.meta.sampleRate, 44100);
  assert.ok(Math.abs(f.meta.duration - 60) < 0.5);
  assert.ok(f.meta.sourceKbps > 180 && f.meta.sourceKbps < 200, `kbps ${f.meta.sourceKbps}`);
  assert.equal(f.meta.hasCover, true);
  assert.ok(f.meta.coverBytes > 0);
  assert.equal(f.meta.tags.title, 'Faixa de teste');
  assert.equal(f.meta.lossless, false);
  assert.equal(f.size, fs.statSync(fixture('src.mp3')).size);
});

test('upload rejeita arquivo que não é áudio', async () => {
  const junk = path.join(dl, 'lixo.mp3');
  fs.writeFileSync(junk, Buffer.from('isto não é áudio'.repeat(100)));
  const res = await fetch(`${base}/api/files`, {
    method: 'POST', headers: { 'X-File-Name': 'lixo.mp3' }, body: fs.readFileSync(junk),
  });
  assert.equal(res.status, 422);
  assert.match((await res.json()).error, /áudio/);
});

const CASES = [
  { format: 'mp3', ext: 'mp3', codec: 'mp3', lossless: false },
  { format: 'm4a', ext: 'm4a', codec: 'aac', lossless: false },
  { format: 'aac', ext: 'aac', codec: 'aac', lossless: false },
  { format: 'ogg', ext: 'ogg', codec: 'vorbis', lossless: false },
  { format: 'opus', ext: 'opus', codec: 'opus', lossless: false },
  { format: 'flac', ext: 'flac', codec: 'flac', lossless: true },
  { format: 'wav', ext: 'wav', codec: 'pcm_s16le', lossless: true },
];

for (const input of ['src.wav', 'src.flac', 'src.m4a', 'src.ogg', 'src.opus', 'src.aac']) {
  test(`entrada ${input} é aceita e convertida para todos os formatos (equilibrado)`, async () => {
    const file = await upload(fixture(input));
    assert.ok(file.meta.duration > 59 && file.meta.duration < 61);
    for (const c of CASES) {
      const job = await convert(file.id, { format: c.format, quality: 'balanced', keepMetadata: true });
      const outName = `${input}-${c.format}.${c.ext}`;
      const { out, disposition } = await download(job.id, outName);
      const info = ffprobeInfo(out);
      assert.equal(info.codec, c.codec, `${input} -> ${c.format}: codec ${info.codec}`);
      assert.ok(Math.abs(info.duration - file.meta.duration) < 0.6,
        `${input} -> ${c.format}: duração ${info.duration} vs ${file.meta.duration}`);
      assert.ok(info.size > 1000, `${input} -> ${c.format}: arquivo pequeno demais`);
      assert.match(disposition, /attachment/);
      assert.match(disposition, /convertido/);
    }
    await srv.store.removeFile(file.id);
  });
}

test('meta de tamanho: 60 s de áudio viram arquivo dentro da meta em todos os formatos com perda', async () => {
  const file = await upload(fixture('src.wav'));
  const targetMB = 0.5; // 500 KB para 60 s = ~67 kbps
  for (const format of ['mp3', 'm4a', 'aac', 'ogg', 'opus']) {
    const job = await convert(file.id, { format, targetMB, keepMetadata: false });
    assert.ok(job.plan.targetBytes === targetMB * 1_000_000);
    assert.ok(job.outputSize <= targetMB * MB * 1.02, `${format}: ${job.outputSize} bytes > meta`);
    assert.ok(job.outputSize >= targetMB * MB * 0.85, `${format}: ${job.outputSize} bytes desperdiça meta`);
    const { out } = await download(job.id, `meta-${format}.${job.plan.ext}`);
    assert.equal(fs.statSync(out).size, job.outputSize);
  }
  await srv.store.removeFile(file.id);
});

test('preservação de metadados: tags e capa mantidas quando ligado, removidas quando desligado', async () => {
  const file = await upload(fixture('src.mp3'));
  const keep = await convert(file.id, { format: 'mp3', quality: 'balanced', keepMetadata: true });
  const { out: kept } = await download(keep.id, 'keep.mp3');
  const kInfo = ffprobeInfo(kept);
  assert.equal(kInfo.tags.title, 'Faixa de teste');
  assert.equal(kInfo.hasCover, true);

  const strip = await convert(file.id, { format: 'mp3', quality: 'balanced', keepMetadata: false });
  const { out: stripped } = await download(strip.id, 'strip.mp3');
  const sInfo = ffprobeInfo(stripped);
  assert.equal(sInfo.tags.title, undefined);
  assert.equal(sInfo.hasCover, false);
  await srv.store.removeFile(file.id);
});

test('original permanece intacto após converter', async () => {
  const before = fs.readFileSync(fixture('src.wav'));
  const file = await upload(fixture('src.wav'));
  await convert(file.id, { format: 'mp3', quality: 'compact' });
  const copy = fs.readFileSync(fixture('src.wav'));
  assert.ok(before.equals(copy));
  await srv.store.removeFile(file.id);
});

test('Range: player consegue buscar posições no áudio convertido', async () => {
  const file = await upload(fixture('src.wav'));
  const job = await convert(file.id, { format: 'mp3', quality: 'balanced' });
  const full = await fetch(`${base}/api/jobs/${job.id}/audio`);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('accept-ranges'), 'bytes');
  const size = job.outputSize;
  const part = await fetch(`${base}/api/jobs/${job.id}/audio`, { headers: { Range: 'bytes=100-199' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), `bytes 100-199/${size}`);
  assert.equal((await part.arrayBuffer()).byteLength, 100);
  const bad = await fetch(`${base}/api/jobs/${job.id}/audio`, { headers: { Range: `bytes=${size + 10}-` } });
  assert.equal(bad.status, 416);
  await srv.store.removeFile(file.id);
});

test('conversão com meta impossível em FLAC informa aviso e estimativa', async () => {
  const file = await upload(fixture('src.wav'));
  const job = await convert(file.id, { format: 'flac', targetMB: 0.01 });
  assert.ok(job.plan.notes.some((n) => n.level === 'warn'));
  assert.equal(job.plan.targetMet, false);
  await srv.store.removeFile(file.id);
});

test('cancelamento interrompe a conversão e não deixa saída parcial', async () => {
  const big = path.join(dl, 'long.wav');
  const { execFileSync } = await import('node:child_process');
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i',
    'sine=frequency=220:duration=2400:sample_rate=48000', '-ac', '2', '-c:a', 'pcm_s16le', big]);
  const file = await upload(big, 'longo.wav');
  const res = await fetch(`${base}/api/jobs`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fileId: file.id, settings: { format: 'flac', quality: 'max' } }),
  });
  const { job } = await res.json();
  await waitFor(async () => (await (await fetch(`${base}/api/jobs/${job.id}`)).json()).job.status === 'running');
  await fetch(`${base}/api/jobs/${job.id}`, { method: 'DELETE' });
  const final = await waitFor(async () => {
    const j = (await (await fetch(`${base}/api/jobs/${job.id}`)).json()).job;
    return ['cancelled', 'done', 'error'].includes(j.status) ? j : null;
  });
  assert.equal(final.status, 'cancelled');
  assert.equal(fs.existsSync(srv.store.jobs.get(job.id).outputPath), false);
  await srv.store.removeFile(file.id);
});

test('segurança: rejeita formato inválido, origem cruzada e caminhos fora da pasta pública', async () => {
  const file = await upload(fixture('src.wav'));
  const badFormat = await fetch(`${base}/api/jobs`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fileId: file.id, settings: { format: '../../etc/passwd' } }),
  });
  assert.equal(badFormat.status, 400);

  const cross = await fetch(`${base}/api/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
    body: JSON.stringify({ fileId: file.id, settings: { format: 'mp3' } }),
  });
  assert.equal(cross.status, 403);

  const traversal = await fetch(`${base}/..%2fpackage.json`);
  assert.equal(traversal.status, 404);
  const shared = await fetch(`${base}/shared/planner.js`);
  assert.equal(shared.status, 200);
  const page = await fetch(`${base}/`);
  assert.match(await page.text(), /<html lang="pt-BR"/);
  await srv.store.removeFile(file.id);
});

test('arquivo inexistente retorna 404 e remoção é idempotente', async () => {
  const res = await fetch(`${base}/api/files/00000000-0000-4000-8000-000000000000/audio`);
  assert.equal(res.status, 404);
  const file = await upload(fixture('src.wav'));
  await srv.store.removeFile(file.id);
  await srv.store.removeFile(file.id);
  assert.equal(srv.store.files.has(file.id), false);
});

test('CORS: origem em ALLOWED_ORIGINS recebe cabeçalhos e preflight; origem desconhecida é bloqueada', async () => {
  process.env.ALLOWED_ORIGINS = 'https://conversor-teste.netlify.app/';
  try {
    const pre = await fetch(`${base}/api/files`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://conversor-teste.netlify.app',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type,x-file-name',
      },
    });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get('access-control-allow-origin'), 'https://conversor-teste.netlify.app');
    assert.match(pre.headers.get('access-control-allow-headers'), /X-File-Name/);

    const health = await fetch(`${base}/api/health`, { headers: { Origin: 'https://conversor-teste.netlify.app' } });
    assert.equal(health.headers.get('access-control-allow-origin'), 'https://conversor-teste.netlify.app');

    const bad = await fetch(`${base}/api/health`, { headers: { Origin: 'https://evil.example' } });
    assert.equal(bad.headers.get('access-control-allow-origin'), null);
    const badPre = await fetch(`${base}/api/files`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } });
    assert.equal(badPre.status, 403);
  } finally {
    delete process.env.ALLOWED_ORIGINS;
  }
});
