import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planConversion, MB, quantizeKbps, FORMATS } from '../shared/planner.js';

const base = {
  duration: 4166, // ~69 min, como um arquivo de 800 MB em WAV 48 kHz estéreo 16 bits
  sourceChannels: 2, sourceSampleRate: 48000, sourceBitDepth: 16, sourceLossless: true,
  coverBytes: 0, keepMetadata: true,
};

test('meta de 45 MB para 69 min em MP3 usa taxa que cabe na meta com folga pequena', () => {
  const plan = planConversion({ ...base, format: 'mp3', targetBytes: 45 * MB });
  assert.equal(plan.mode, 'target');
  assert.equal(plan.targetMet, true);
  assert.ok(plan.estimatedBytes <= 45 * MB, `estimado ${plan.estimatedBytes}`);
  assert.ok(plan.estimatedBytes >= 40 * MB, `desperdício de qualidade: ${plan.estimatedBytes}`);
  assert.ok([80, 96].includes(plan.bitrateKbps), `taxa ${plan.bitrateKbps}`);
  assert.equal(plan.channels, 2, 'a ~86 kbps o estéreo ainda compensa');
});

test('meta muito baixa em MP3 reduz para mono e informa limitação', () => {
  const plan = planConversion({ ...base, format: 'mp3', targetBytes: 10 * MB });
  assert.equal(plan.targetMet, false);
  assert.equal(plan.bitrateKbps, FORMATS.mp3.minKbps);
  assert.equal(plan.channels, 1);
  assert.ok(plan.notes.some((n) => n.level === 'warn' && /Opus/.test(n.text)));
});

test('Opus atinge meta baixa com taxa menor e sem aviso de limite', () => {
  const plan = planConversion({ ...base, format: 'opus', targetBytes: 10 * MB });
  assert.equal(plan.targetMet, true);
  assert.ok(plan.bitrateKbps >= 16 && plan.bitrateKbps <= 25, `taxa ${plan.bitrateKbps}`);
  assert.equal(plan.sampleRate, 48000);
});

test('origem compactada não recebe taxa acima da original em modo meta grande', () => {
  const src = { ...base, sourceLossless: false, sourceKbps: 128, sourceChannels: 2 };
  const plan = planConversion({ ...src, format: 'mp3', targetBytes: 500 * MB, duration: 600 });
  assert.equal(plan.bitrateKbps, 128);
  assert.ok(plan.notes.some((n) => /origem/.test(n.text)));
});

test('preset máximo em MP3 de 320 kbps mantém 320 sem arredondar para baixo', () => {
  const src = { ...base, sourceLossless: false, sourceKbps: 319.6 };
  const plan = planConversion({ ...src, format: 'mp3', quality: 'max' });
  assert.equal(plan.bitrateKbps, 320);
  assert.equal(plan.targetBytes, null);
});

test('preset máximo sem origem compactada usa o teto do codec', () => {
  const plan = planConversion({ ...base, format: 'm4a', quality: 'max' });
  assert.equal(plan.bitrateKbps, 256);
  assert.equal(plan.lossless, false);
});

test('preset equilibrado respeita a taxa da origem quando ela é menor', () => {
  const src = { ...base, sourceLossless: false, sourceKbps: 96 };
  const plan = planConversion({ ...src, format: 'ogg', quality: 'balanced' });
  assert.ok(plan.bitrateKbps <= 98, `taxa ${plan.bitrateKbps}`);
});

test('personalizado é limitado pelo codec e avisa quando passa da origem', () => {
  const src = { ...base, sourceLossless: false, sourceKbps: 96 };
  const plan = planConversion({ ...src, format: 'mp3', quality: 'custom', customKbps: 999 });
  assert.equal(plan.bitrateKbps, 320);
  const low = planConversion({ ...src, format: 'mp3', quality: 'custom', customKbps: 200 });
  assert.equal(low.bitrateKbps, 192, 'MP3 usa passos CBR válidos: 200 vira 192');
  assert.ok(low.notes.some((n) => /Acima da taxa original/.test(n.text)));
});

test('FLAC e WAV são sem perda: mantêm canais e taxa de amostragem', () => {
  const flac = planConversion({ ...base, format: 'flac', quality: 'max' });
  assert.equal(flac.lossless, true);
  assert.equal(flac.bitrateKbps, null);
  assert.equal(flac.channels, 2);
  assert.equal(flac.sampleRate, 48000);

  const wav = planConversion({ ...base, format: 'wav', quality: 'balanced', sourceBitDepth: 24 });
  assert.equal(wav.pcmCodec, 'pcm_s24le');
  assert.equal(wav.estimatedBytes, Math.round(4166 * 48000 * 2 * 3) + 44);
});

test('meta de tamanho com saída sem perda gera aviso honesto', () => {
  const plan = planConversion({ ...base, format: 'flac', targetBytes: 45 * MB });
  assert.equal(plan.targetMet, false);
  assert.ok(plan.notes.some((n) => n.level === 'warn' && /sem perda/.test(n.text)));
});

test('capa embutida reduz o orçamento de áudio quando metadados são mantidos', () => {
  const withCover = planConversion({ ...base, format: 'mp3', targetBytes: 45 * MB, coverBytes: 2 * MB });
  const noCover = planConversion({ ...base, format: 'mp3', targetBytes: 45 * MB, coverBytes: 2 * MB, keepMetadata: false });
  assert.ok(withCover.bitrateKbps <= noCover.bitrateKbps);
  assert.equal(noCover.keepCover, false);
  assert.equal(withCover.keepCover, true);
});

test('metadados desligados removem capa e tags do plano', () => {
  const plan = planConversion({ ...base, format: 'm4a', quality: 'balanced', coverBytes: 1000, keepMetadata: false });
  assert.equal(plan.keepTags, false);
  assert.equal(plan.keepCover, false);
});

test('formatos sem suporte a capa não a mantêm', () => {
  const plan = planConversion({ ...base, format: 'opus', quality: 'balanced', coverBytes: 1000 });
  assert.equal(plan.keepCover, false);
});

test('multicanal vira estéreo em formatos com perda', () => {
  const plan = planConversion({ ...base, sourceChannels: 6, format: 'aac', quality: 'balanced' });
  assert.equal(plan.channels, 2);
  assert.ok(plan.notes.some((n) => /multicanal/.test(n.text)));
});

test('meta impossível de calcular sem duração gera erro claro', () => {
  assert.throws(() => planConversion({ ...base, duration: 0, format: 'mp3', targetBytes: MB }), /duração desconhecida/);
});

test('quantizeKbps escolhe passo CBR válido do MP3', () => {
  assert.equal(quantizeKbps(FORMATS.mp3, 100), 96);
  assert.equal(quantizeKbps(FORMATS.mp3, 10), 32);
  assert.equal(quantizeKbps(FORMATS.opus, 47.9), 47);
});
