import test from 'node:test';
import assert from 'node:assert/strict';
import { fft, bandFeatures, alignAudio, theilSen, SR } from '../public/video/sync-core.js';
import { fakeSpeech, toInt16, cameraTake } from './video-helpers.js';

test('fft confere com a DFT direta e a inversa devolve o sinal', () => {
  const n = 64;
  const re = new Float64Array(n); const im = new Float64Array(n);
  for (let i = 0; i < n; i++) re[i] = Math.sin(i * 0.7) + (i % 5) * 0.1;
  const orig = Float64Array.from(re);
  const dr = new Float64Array(n); const di = new Float64Array(n);
  for (let k = 0; k < n; k++) for (let t = 0; t < n; t++) {
    const a = (-2 * Math.PI * k * t) / n;
    dr[k] += orig[t] * Math.cos(a); di[k] += orig[t] * Math.sin(a);
  }
  fft(re, im);
  for (let k = 0; k < n; k++) { assert.ok(Math.abs(re[k] - dr[k]) < 1e-9); assert.ok(Math.abs(im[k] - di[k]) < 1e-9); }
  fft(re, im, true);
  for (let i = 0; i < n; i++) assert.ok(Math.abs(re[i] - orig[i]) < 1e-9);
});

test('theilSen ignora pontos fora da curva', () => {
  const xs = [0, 10, 20, 30, 40, 50]; const ys = [1, 1.1, 1.2, 9, 1.4, 1.5];
  const { a, b } = theilSen(xs, ys);
  assert.ok(Math.abs(a - 1) < 0.02 && Math.abs(b - 0.01) < 0.002);
});

test('características: mesmo número de quadros e energia maior onde há fala', () => {
  const pcm = toInt16(fakeSpeech(30, 3));
  const f = bandFeatures(pcm);
  assert.equal(f.frames, Math.floor((pcm.length - 256) / 80) + 1);
  const sorted = Float32Array.from(f.total).sort();
  assert.ok(sorted[Math.floor(sorted.length * 0.9)] - sorted[Math.floor(sorted.length * 0.1)] > 15);
});

const FULL_F = fakeSpeech(20 * 60, 7);
const FULL = toInt16(FULL_F); // 20 min de "áudio bom"

test('acha um trecho de 4 min dentro de 20 min com erro < 3 ms (microfone ruim, ruído e ganho diferente)', () => {
  const start = 317.42;
  const ref = toInt16(cameraTake(FULL_F, start, 240, { noise: 0.06, gain: 0.3 }));
  const r = alignAudio(FULL, ref);
  assert.ok(Math.abs(r.offsetSec - start) < 0.003, `offset ${r.offsetSec} esperado ${start}`);
  assert.equal(r.confidence, 'alta');
  assert.ok(Math.abs(r.rate - 1) < 2e-5);
  assert.equal(r.method, 'constante');
  assert.ok(r.coverage > 0.999);
});

test('mede e corrige a deriva de relógio (+60 ppm) em 4 min', () => {
  const start = 600.0;
  const rate = 1 + 60e-6; // a câmera "anda" mais devagar/mais rápido em relação ao gravador
  const ref = toInt16(cameraTake(FULL_F, start, 240, { rate, noise: 0.05, gain: 0.35, seed: 4 }));
  const r = alignAudio(FULL, ref);
  assert.equal(r.method, 'deriva', `método ${r.method}, deriva ${r.driftMs} ms`);
  assert.ok(Math.abs(r.rate - rate) < 15e-6, `rate ${r.rate}`);
  assert.ok(Math.abs(r.offsetSec - start) < 0.004, `offset ${r.offsetSec}`);
});

test('vídeo que começa antes do áudio bom: cobertura parcial e instante inicial negativo', () => {
  const ref = toInt16(cameraTake(FULL_F, -30, 120, { noise: 0.04, gain: 0.4, seed: 5 }));
  const r = alignAudio(FULL, ref);
  assert.ok(Math.abs(r.offsetSec - -30) < 0.01, `offset ${r.offsetSec}`);
  assert.ok(r.coverage > 0.7 && r.coverage < 0.8, `cobertura ${r.coverage}`);
  assert.ok(r.coverStart > 29 && r.coverStart < 31);
});

test('áudio sem relação: confiança baixa (não inventa alinhamento)', () => {
  const other = toInt16(fakeSpeech(150, 99));
  const r = alignAudio(FULL, other);
  assert.equal(r.confidence, 'baixa', `score ${r.coarse.score}, 2º ${r.coarse.second}`);
});

test('rejeita áudio curto demais', () => {
  assert.throws(() => alignAudio(FULL, new Int16Array(SR * 5)), /15 segundos/);
});
