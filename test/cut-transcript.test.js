import test from 'node:test';
import assert from 'node:assert/strict';
import { planTakes, MIN_TAKE, MAX_TAKE } from '../public/video/planner-cuts.js';

const kfs = (dur, gop) => Array.from({ length: Math.floor(dur / gop) }, (_, i) => (i + 1) * gop);

test('cortes caem logo depois do fim de frase quando há fala', () => {
  // frases de 3 a 7 s, sem keyframes: cada corte deve vir 0,1 s depois de um fim de frase
  const ends = [];
  let t = 0; let k = 0;
  while (t < 1200) { t += 3 + ((k * 37) % 40) / 10; ends.push(t); k++; }
  const dur = 1200;
  const r = planTakes(dur, { keyframes: kfs(dur, 2), sentenceEnds: ends });
  r.takes.forEach((tk, i) => {
    const l = tk.end - tk.start;
    assert.ok(l >= MIN_TAKE - 1e-6 && l <= MAX_TAKE + 1e-6, `take ${i} ${l}`);
    // o corte vem depois da última palavra (0 a 0,6 s depois do fim da frase), nunca antes
    if (i < r.takes.length - 1) {
      const before = ends.filter((e) => e <= tk.end + 1e-9);
      const since = tk.end - Math.max(...before);
      assert.ok(since >= -1e-9 && since <= 0.6 + 1e-9, `corte ${tk.end}: ${since.toFixed(2)} s depois da última frase`);
    }
  });
});

test('take que começa fora de quadro-chave é recodificado; os demais copiam', () => {
  const ends = Array.from({ length: 40 }, (_, i) => 50 + i * 7.3);
  const dur = 400;
  const r = planTakes(dur, { keyframes: [0, 10, 20, 30, 40], sentenceEnds: ends });
  assert.equal(r.mode, 'misto');
  assert.ok(r.takes.some((t) => t.reencode) && r.takes.some((t) => !t.reencode));
  r.takes.forEach((t) => {
    const isKf = [0, 10, 20, 30, 40].some((k) => Math.abs(k - t.start) < 0.002);
    assert.equal(t.reencode, !isKf);
  });
});

test('sem fala, o planejador continua igual: quadros-chave e pausas', () => {
  const r = planTakes(900, { keyframes: kfs(900, 2) });
  assert.equal(r.mode, 'quadros-chave');
  assert.ok(r.takes.every((t) => !t.reencode));
});

test('com ganchos disponíveis, os takes começam nos ganchos', () => {
  const ends = [];
  let t = 0; let k = 0;
  while (t < 900) { t += 2.5 + (k % 4) * 0.7; ends.push(t); k++; }
  const hooks = ends.filter((_, i) => i % 2 === 0).map((e) => ({ t: e + 0.1, score: 1 }));
  const r = planTakes(900, { keyframes: kfs(900, 2), sentenceEnds: ends, hooks });
  const hookTimes = hooks.map((h) => h.t);
  r.takes.slice(1).forEach((tk) => {
    assert.ok(Math.min(...hookTimes.map((x) => Math.abs(x - tk.start))) <= 0.5, `take começa em ${tk.start}, longe de um gancho`);
  });
});
