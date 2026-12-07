import test from 'node:test';
import assert from 'node:assert/strict';
import { planTakes, detectPauses, MIN_TAKE, MAX_TAKE } from '../public/video/planner-cuts.js';

const kfs = (dur, gop) => Array.from({ length: Math.floor(dur / gop) }, (_, i) => (i + 1) * gop);
const okTakes = (r, dur) => {
  assert.equal(r.takes[0].start, 0);
  assert.ok(Math.abs(r.takes.at(-1).end - dur) < 1e-6);
  r.takes.forEach((t, i) => {
    const l = t.end - t.start;
    assert.ok(l >= MIN_TAKE - 1e-6 && l <= MAX_TAKE + 1e-6, `take ${i} len ${l}`);
    if (i) assert.equal(t.start, r.takes[i - 1].end);
  });
};

test('vídeo curto vira um take só', () => {
  assert.equal(planTakes(70, {}).takes.length, 1);
});
test('15 min com GOP 2 s: takes válidos e contíguos', () => {
  const r = planTakes(900, { keyframes: kfs(900, 2) });
  okTakes(r, 900);
  assert.equal(r.mode, 'quadros-chave');
  assert.ok(r.takes.length >= 10 && r.takes.length <= 23);
});
test('prefere cortar em pausas', () => {
  const pauses = [{ start: 63.5, end: 64.6 }];
  const r = planTakes(130, { keyframes: kfs(130, 1), pauses });
  okTakes(r, 130);
  assert.ok(r.takes[0].end >= 63 && r.takes[0].end <= 65, String(r.takes[0].end));
});
test('GOP enorme cai para corte exato', () => {
  const r = planTakes(400, { keyframes: [0, 200] });
  okTakes(r, 400);
  assert.equal(r.mode, 'exato');
  assert.ok(r.takes.every((t) => t.reencode));
});
test('duração sem solução exata sempre cabe (ex.: 100 s)', () => {
  okTakes(planTakes(100, { keyframes: kfs(100, 1) }), 100);
});
test('detectPauses acha silêncio entre falas', () => {
  const sr = 8000, pcm = new Int16Array(sr * 10);
  let s = 1;
  for (let i = 0; i < pcm.length; i++) { s = (s * 1103515245 + 12345) & 0x7fffffff; const t = i / sr; pcm[i] = (t > 4 && t < 5.2) ? (s % 20) - 10 : ((s % 6000) - 3000); }
  const p = detectPauses(pcm, sr);
  assert.equal(p.length, 1);
  assert.ok(Math.abs(p[0].start - 4) < 0.1 && Math.abs(p[0].end - 5.2) < 0.1);
});
