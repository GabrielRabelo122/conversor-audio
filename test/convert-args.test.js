import test from 'node:test';
import assert from 'node:assert/strict';
import { buildConvertArgs } from '../public/video/pipeline.js';

test('conversão rápida usa predefinição ultrafast; equilibrada (padrão), veryfast', () => {
  const padrao = buildConvertArgs({ input: 'a.mp4', out: 'b.mp4', format: 'mp4' });
  assert.equal(padrao[padrao.indexOf('-preset') + 1], 'veryfast');
  const rapida = buildConvertArgs({ input: 'a.mp4', out: 'b.mp4', format: 'mp4', speed: 'rapida' });
  assert.equal(rapida[rapida.indexOf('-preset') + 1], 'ultrafast');
  const eq = buildConvertArgs({ input: 'a.mp4', out: 'b.mp4', format: 'mp4', speed: 'equilibrada' });
  assert.equal(eq[eq.indexOf('-preset') + 1], 'veryfast');
});

test('WebM (VP8) não recebe predefinição x264', () => {
  const a = buildConvertArgs({ input: 'a.mp4', out: 'b.webm', format: 'webm' });
  assert.ok(!a.includes('-preset'));
  assert.ok(a.includes('libvpx'));
});

test('qualidade e altura continuam valendo', () => {
  const a = buildConvertArgs({ input: 'a.mp4', out: 'b.mp4', format: 'mp4', quality: 'baixa', height: 720 });
  assert.equal(a[a.indexOf('-crf') + 1], '29');
  assert.ok(a.join(' ').includes('min(720,ih)'));
});
