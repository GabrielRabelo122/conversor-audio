import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planVideo } from '../public/video/compress.js';
import { buildConvertArgs } from '../public/video/pipeline.js';

const culto = { size: 2e9, duration: 3000, width: 1920, height: 1080 };

test('cada opção fica menor que a anterior, sem mexer no tamanho da imagem', () => {
  const leve = planVideo(culto, { mode: 'leve' });
  const bem = planVideo(culto, { mode: 'bem' });
  assert.ok(leve.bytes < culto.size * 0.65 && bem.bytes < leve.bytes);
  assert.equal(leve.height, 0);
  assert.equal(bem.height, 0);
});

test('vídeo já leve nunca é planejado maior que o original', () => {
  const src = { size: 30e6, duration: 300, width: 1920, height: 1080 };
  for (const mode of ['leve', 'bem']) assert.ok(planVideo(src, { mode }).bytes < src.size);
});

test('limite em MB: cabe, e diminui a imagem quando precisa', () => {
  for (const targetMB of [100, 300, 900]) assert.ok(planVideo(culto, { mode: 'limite', targetMB }).bytes <= targetMB * 1e6);
  const p = planVideo(culto, { mode: 'limite', targetMB: 200 });
  assert.ok(p.height > 0 && p.height < 1080);
  assert.match(p.note, /p\.$/);
  assert.match(planVideo(culto, { mode: 'limite', targetMB: 5 }).note, /pequeno demais/);
  assert.ok(planVideo({ size: 10e6, duration: 60, width: 1280, height: 720 }, { mode: 'limite', targetMB: 900 }).bytes <= 10e6);
});

test('vídeo em pé: 720p é o lado menor', () => {
  const p = planVideo({ ...culto, width: 1080, height: 1920 }, { mode: 'leve', height: 720 });
  assert.equal(p.height, 720);
});

test('motor de reserva respeita a taxa pedida', () => {
  const a = buildConvertArgs({ input: 'a', out: 'b', format: 'mp4', videoBitrate: 800000, audioBitrate: 96000 }).join(' ');
  assert.ok(a.includes('-b:v 800000') && a.includes('-maxrate 1200000') && a.includes('-b:a 96000') && !a.includes('-crf') && !a.includes('160k'));
});
