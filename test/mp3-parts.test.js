import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canSplit, planParts, partArgs, sliceFrames } from '../public/mp3-parts.js';

const ff = (...a) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...a], { maxBuffer: 1 << 28 });

for (const rate of [44100, 48000]) {
  test(`MP3 em pedaços é igual ao feito de uma vez (${rate} Hz)`, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'partes-'));
    const f = (n) => path.join(dir, n);
    ff('-f', 'lavfi', '-i', `aevalsrc='0.4*sin(2*PI*(200+3*t)*t)+0.1*sin(2*PI*1370*t)|0.3*sin(2*PI*330*t)':s=${rate}:d=100`, f('in.wav'));
    const plan = { format: 'mp3', bitrateKbps: 192, channels: 2, sampleRate: rate };
    const parts = planParts(100, rate, 3);
    const joined = Buffer.concat(parts.map((p, i) => { ff(...(p.start ? ['-ss', p.start.toFixed(6)] : []), ...(p.length ? ['-t', p.length.toFixed(6)] : []), '-i', f('in.wav'), '-f', 's16le', f('p.pcm')); ff(...partArgs(plan, f('p.pcm'), f(`${i}.mp3`))); return sliceFrames(fs.readFileSync(f(`${i}.mp3`)), p); }));
    fs.writeFileSync(f('partes.mp3'), joined);
    ff('-i', f('in.wav'), '-f', 's16le', f('p.pcm')); ff(...partArgs(plan, f('p.pcm'), f('unico.mp3')));
    assert.equal(joined.length, fs.statSync(f('unico.mp3')).size, 'mesmo número de quadros');
    const pcm = (n) => { const b = ff('-i', f(n), '-f', 's16le', '-'); return new Int16Array(b.buffer.slice(b.byteOffset, b.byteOffset + (b.length & ~1))); };
    const a = pcm('partes.mp3'); const b = pcm('unico.mp3');
    assert.equal(a.length, b.length);
    let worst = 0;
    for (let i = 0; i < a.length; i++) worst = Math.max(worst, Math.abs(a[i] - b[i]));
    assert.ok(worst < 400, `maior diferença ${worst}`); // bem abaixo de 1% do volume: sem estalo na emenda
    fs.rmSync(dir, { recursive: true });
  });
}

test('só divide quando dá para emendar sem perder qualidade', () => {
  const plan = { format: 'mp3', sampleRate: 48000 };
  const wav = { codec: 'pcm_s16le', sampleRate: 48000, duration: 3000 };
  assert.deepEqual(canSplit(plan, wav, 8), { engines: 4, count: 25 });
  assert.deepEqual(canSplit(plan, { ...wav, codec: 'aac', video: {}, duration: 90 }, 4), { engines: 3, count: 3 });
  for (const bad of [{ codec: 'wmav2' }, { sampleRate: 44100 }, { channels: 6 }, { duration: 20 }]) assert.equal(canSplit(plan, { ...wav, ...bad }, 8), null);
  assert.equal(canSplit(plan, wav, 1), null);
});
