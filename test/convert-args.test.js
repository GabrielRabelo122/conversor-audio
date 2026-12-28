import { boundThreads } from '../public/video/engine.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildConvertArgs, buildRemuxArgs, canRemux, CONVERT_FORMATS } from '../public/video/pipeline.js';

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

test('Original troca só o contêiner quando o vídeo já é H.264', () => {
  const info = { vcodec: 'h264', acodec: 'aac', height: 1080 };
  assert.ok(canRemux(info, { format: 'mp4', quality: 'original' }));
  assert.ok(!canRemux(info, { format: 'webm', quality: 'original' }));
  assert.ok(!canRemux(info, { format: 'mp4', quality: 'original', height: 720 }));
  assert.ok(!canRemux(info, { format: 'mp4', quality: 'alta' }));
  assert.ok(!canRemux({ vcodec: 'hevc' }, { format: 'mp4', quality: 'original' }));
  assert.ok(buildRemuxArgs({ input: 'a', out: 'b', format: 'mp4', info: { acodec: 'pcm_s16le' } }).join(' ').includes('-c:v copy -c:a aac'));
});

test('nenhum formato de vídeo usa Opus, que derruba a aba neste motor', () => {
  for (const format of Object.keys(CONVERT_FORMATS)) assert.ok(!buildConvertArgs({ input: 'a', out: 'b', format }).includes('libopus'));
});

test('threads limitadas em qualquer computador: o motor trava se passar de 32', () => {
  const args = boundThreads(['-v', 'error', '-i', 'v', '-ss', '1', '-i', 'som', '-i', 'logo', '-c:v', 'libx264', '-y', 'saida.mp4'], 64);
  assert.equal(args.join(' '), '-filter_threads 2 -filter_complex_threads 2 -v error -threads 2 -i v -ss 1 -threads 2 -i som -threads 2 -i logo -c:v libx264 -y -threads 8 saida.mp4');
  assert.equal(boundThreads(['-i', 'a', 'b'], undefined).at(-2), '4');
});
