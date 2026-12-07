import test from 'node:test';
import assert from 'node:assert/strict';
import { transcribeAudio, SAMPLE_RATE } from '../public/video/transcribe-core.js';

const pcmOf = (sec) => new Int16Array(Math.round(sec * SAMPLE_RATE));

test('partes com sobreposição: cada frase aparece uma vez, na ordem certa', async () => {
  // asr falso: uma frase a cada 5 s dentro da parte (tempos relativos)
  const asr = async (f32) => {
    const out = [];
    for (let s = 0; s + 3 <= f32.length / SAMPLE_RATE; s += 5) out.push({ start: s, end: s + 3, text: 'frase.' });
    return out;
  };
  const segs = await transcribeAudio(pcmOf(300), { asrPiece: asr, pieceSec: 120, overlapSec: 4 });
  const starts = segs.map((s) => s.start);
  assert.deepEqual(starts, Array.from({ length: 60 }, (_, i) => i * 5));
});

test('frase que cruza a fronteira não é repetida', async () => {
  let call = 0;
  const asr = async () => {
    call++;
    if (call === 1) return [{ start: 118, end: 123, text: 'frase longa que cruza.' }];
    return [{ start: 0, end: 2, text: 'cauda repetida.' }, { start: 3, end: 5, text: 'nova.' }];
  };
  const segs = await transcribeAudio(pcmOf(200), { asrPiece: asr, pieceSec: 120, overlapSec: 4 });
  assert.deepEqual(segs.map((s) => s.text), ['frase longa que cruza.', 'nova.']);
  assert.equal(segs[1].start, 123);
});

test('progresso vai até 1 e a parada cancela entre partes', async () => {
  const seen = [];
  await transcribeAudio(pcmOf(250), { asrPiece: async () => [], pieceSec: 120, onProgress: (f) => seen.push(f) });
  assert.equal(seen.at(-1), 1);
  let n = 0;
  await assert.rejects(transcribeAudio(pcmOf(500), {
    asrPiece: async () => { n++; return []; }, pieceSec: 120, shouldStop: () => n >= 1,
  }), /cancelada/);
  assert.equal(n, 1);
});

test('Float32 de entrada não é desanexado ao copiar a parte', async () => {
  const f = new Float32Array(SAMPLE_RATE * 10);
  const seen = [];
  await transcribeAudio(f, { asrPiece: async (a) => { seen.push(a.buffer !== f.buffer); return []; } });
  assert.deepEqual(seen, [true]);
  assert.equal(f.length, SAMPLE_RATE * 10);
});
