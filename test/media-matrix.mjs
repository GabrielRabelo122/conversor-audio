// Matriz de testes de mídia (manual, precisa de ffmpeg): formatos de áudio e vídeo, deriva,
// casos negativos, cortes e exportação com verificação de sincronia A/V.
// Uso: node test/media-matrix.mjs            (todos os casos)
//      ONLY=V03,V08 node test/media-matrix.mjs   (só alguns)
// Os arquivos gerados ficam em MEDIA_DIR (padrão: pasta temporária do sistema).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);
const { fakeSpeech, cameraTake } = await load('test/video-helpers.js');
const { alignAudio } = await load('public/video/sync-core.js');
const { planTakes, detectPauses } = await load('public/video/planner-cuts.js');
const { buildTakeArgs, canCopyFor } = await load('public/video/pipeline.js');

const DIR = process.env.MEDIA_DIR || path.join(os.tmpdir(), 'media-matrix');
fs.mkdirSync(DIR, { recursive: true });
const SR = 8000;
const MB = 1 << 30;
const run = (cmd, args) => execFileSync(cmd, args, { maxBuffer: MB, stdio: ['ignore', 'pipe', 'pipe'] });
const ff = (args) => run('ffmpeg', ['-v', 'error', '-y', ...args]);
const probe = (file) => JSON.parse(run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]).toString());

function wav8k(f64, file) {
  const n = f64.length; const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVEfmt ', 8); buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(SR, 24); buf.writeUInt32LE(SR * 2, 28);
  buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(f64[i] * 20000))), 44 + i * 2);
  fs.writeFileSync(file, buf);
}
function pcm8k(file) {
  let buf;
  try { buf = run('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:a:0', '-vn', '-ac', '1', '-ar', '8000', '-f', 's16le', '-']); }
  catch { return null; }
  const even = buf.length - (buf.length % 2);
  const copy = new Uint8Array(even); copy.set(buf.subarray(0, even));
  return new Int16Array(copy.buffer);
}
function keyframes(file) {
  const t = run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,flags', '-of', 'csv=p=0', file]).toString();
  return t.split('\n').map((l) => l.split(',')).filter(([p, f]) => f && f.includes('K') && isFinite(+p)).map(([p]) => +p).sort((a, b) => a - b);
}
function addBeep(arr, t) { const s = Math.round(t * SR); for (let i = 0; i < 0.12 * SR; i++) arr[s + i] += 0.6 * Math.sin(2 * Math.PI * 3000 * i / SR); }
const BEEPS = []; for (let t = 60; t < 3540; t += 20) BEEPS.push(t);
function makeGoodF64() { const g = fakeSpeech(3600, 11); BEEPS.forEach((t) => addBeep(g, t)); return g; }

// ---- mestre de áudio bom (1 hora) em vários formatos
const GOOD_WAV8 = path.join(DIR, 'good8k.wav');
if (!fs.existsSync(GOOD_WAV8)) wav8k(makeGoodF64(), GOOD_WAV8);
const GOOD_FMT = {
  wav48: ['good.wav', ['-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le']],
  mp3: ['good.mp3', ['-ar', '44100', '-ac', '2', '-c:a', 'libmp3lame', '-b:a', '128k']],
  flac: ['good.flac', ['-ar', '48000', '-ac', '2', '-c:a', 'flac']],
  m4a: ['good.m4a', ['-ar', '48000', '-ac', '2', '-c:a', 'aac', '-b:a', '96k']],
  ogg: ['good.ogg', ['-ar', '48000', '-ac', '2', '-c:a', 'libopus', '-b:a', '96k']],
};
for (const [f, a] of Object.values(GOOD_FMT)) { const out = path.join(DIR, f); if (!fs.existsSync(out)) ff(['-i', GOOD_WAV8, ...a, out]); }

// ---- casos de vídeo
const H264 = ['-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-crf', '23'];
const V = [
  { id: 'V01_mp4_h264_aac_360p25', ext: 'mp4', w: 640, h: 360, fps: 25, gop: 50, v: H264, a: ['-c:a', 'aac', '-b:a', '96k', '-ar', '48000', '-ac', '2'], start: 1000.37, dur: 300, rate: 1, noise: 0.05, gain: 0.4, good: 'wav48' },
  { id: 'V02_mov_h264_1080p2997_aac44', ext: 'mov', w: 1920, h: 1080, fps: '30000/1001', gop: 60, v: ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p'], a: ['-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-ac', '2'], start: 2222.8, dur: 300, rate: 1, noise: 0.08, gain: 0.3, good: 'mp3' },
  { id: 'V03_mkv_h264_720p60_opus', ext: 'mkv', w: 1280, h: 720, fps: 60, gop: 120, v: H264, a: ['-c:a', 'libopus', '-b:a', '96k', '-ar', '48000', '-ac', '2'], start: 500.5, dur: 300, rate: 1, noise: 0.06, gain: 0.35, good: 'flac' },
  { id: 'V04_webm_vp9_opus_240p24', ext: 'webm', w: 320, h: 240, fps: 24, gop: 48, v: ['-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '0', '-crf', '40', '-pix_fmt', 'yuv420p'], a: ['-c:a', 'libopus', '-b:a', '64k', '-ar', '48000', '-ac', '2'], start: 3001.2, dur: 300, rate: 1, noise: 0.05, gain: 0.4, good: 'ogg' },
  { id: 'V05_mp4_mono22k_agc_32k', ext: 'mp4', w: 640, h: 360, fps: 25, gop: 50, v: H264, a: ['-c:a', 'aac', '-b:a', '32k', '-ar', '22050', '-ac', '1'], af: 'dynaudnorm=f=150:g=15', start: 1500.9, dur: 300, rate: 1, noise: 0.15, gain: 0.2, good: 'm4a' },
  { id: 'V06_mp4_deriva_mais100ms', ext: 'mp4', w: 640, h: 360, fps: 25, gop: 50, v: H264, a: ['-c:a', 'aac', '-b:a', '96k', '-ar', '48000', '-ac', '2'], start: 1000.0, dur: 300, rate: 1.00033, noise: 0.05, gain: 0.4, good: 'wav48' },
  { id: 'V07_mp4_deriva_menos100ms', ext: 'mp4', w: 640, h: 360, fps: 25, gop: 50, v: H264, a: ['-c:a', 'aac', '-b:a', '96k', '-ar', '48000', '-ac', '2'], start: 2000.3, dur: 300, rate: 0.99967, noise: 0.05, gain: 0.4, good: 'mp3' },
  { id: 'V08_mp4_retrato720x1280_gop250', ext: 'mp4', w: 720, h: 1280, fps: 30, gop: 250, v: H264, a: ['-c:a', 'aac', '-b:a', '96k', '-ar', '48000', '-ac', '2'], start: 800.6, dur: 300, rate: 1, noise: 0.05, gain: 0.4, good: 'wav48' },
  { id: 'V09_mp4_sem_audio', ext: 'mp4', w: 640, h: 360, fps: 25, gop: 50, v: H264, a: [], noAudio: true, start: 0, dur: 120, rate: 1, expect: 'noaudio' },
  { id: 'V10_m4a_so_audio', ext: 'm4a', audioOnly: true, start: 0, dur: 120, rate: 1, noise: 0.05, gain: 0.4, expect: 'novideo' },
  { id: 'V11_curto_12s', ext: 'mp4', w: 640, h: 360, fps: 25, gop: 50, v: H264, a: ['-c:a', 'aac', '-b:a', '96k', '-ar', '48000', '-ac', '2'], start: 1200.2, dur: 12, rate: 1, noise: 0.05, gain: 0.4, good: 'wav48', expect: 'short' },
  { id: 'V12_40s_take_unico', ext: 'mp4', w: 640, h: 360, fps: 25, gop: 50, v: H264, a: ['-c:a', 'aac', '-b:a', '96k', '-ar', '48000', '-ac', '2'], start: 700.1, dur: 40, rate: 1, noise: 0.05, gain: 0.4, good: 'wav48' },
  { id: 'V13_negativo_outra_gravacao', ext: 'mp4', w: 640, h: 360, fps: 25, gop: 50, v: H264, a: ['-c:a', 'aac', '-b:a', '96k', '-ar', '48000', '-ac', '2'], start: 0, dur: 300, rate: 1, noise: 0.05, gain: 0.4, good: 'wav48', foreign: true, expect: 'lowconf' },
  { id: 'V14_gop_unico_corte_exato', ext: 'mp4', w: 640, h: 360, fps: 25, gop: 100000, v: H264, a: ['-c:a', 'aac', '-b:a', '96k', '-ar', '48000', '-ac', '2'], start: 1800.45, dur: 300, rate: 1, noise: 0.05, gain: 0.4, good: 'ogg' },
];

function flashesFor(v) {
  if (v.noAudio || v.audioOnly || v.foreign) return [];
  const out = [];
  for (const t of BEEPS) { const tv = (t - v.start) / v.rate; if (tv >= 0 && tv < v.dur - 0.3) out.push(tv); }
  return out;
}

function buildVideo(v) {
  const out = path.join(DIR, `${v.id}.${v.ext}`);
  if (fs.existsSync(out)) return out;
  const camWav = path.join(DIR, `${v.id}_cam.wav`);
  if (v.audioOnly || !v.noAudio) {
    const goodF = v.foreign ? fakeSpeech(v.dur, 999) : cameraSource(v);
    wav8k(goodF, camWav);
  }
  if (v.audioOnly) { ff(['-i', camWav, '-c:a', 'aac', '-b:a', '96k', out]); return out; }
  const args = ['-f', 'lavfi', '-i', `color=c=black:s=${v.w}x${v.h}:r=${v.fps}:d=${v.dur}`];
  if (!v.noAudio) args.push('-i', camWav);
  const fl = flashesFor(v);
  if (fl.length) args.push('-vf', fl.map((f) => `drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='between(t,${f.toFixed(3)},${(f + 0.12).toFixed(3)})'`).join(','));
  args.push(...v.v, '-g', String(v.gop), '-sc_threshold', '0');
  if (v.noAudio) args.push('-an');
  else { args.push(...v.a); if (v.af) args.push('-af', v.af); args.push('-shortest'); }
  args.push(out);
  ff(args);
  return out;
}

let GOOD_F64 = null;
function cameraSource(v) {
  if (!GOOD_F64) GOOD_F64 = makeGoodF64();
  return cameraTake(GOOD_F64, v.start, v.dur, { rate: v.rate, noise: v.noise, gain: v.gain, seed: 9 });
}

// ---- verificação de áudio e vídeo exportados
function detectFlashes(file, lo, hi) {
  const g = run('ffmpeg', ['-v', 'error', '-i', file, '-an', '-vf', 'fps=50,scale=4:4,format=gray', '-f', 'rawvideo', '-']);
  const n = g.length / 16; const lum = new Float64Array(n);
  for (let i = 0; i < n; i++) { let s = 0; for (let j = 0; j < 16; j++) s += g[i * 16 + j]; lum[i] = s / 16; }
  const out = [];
  for (let i = 1; i < n; i++) { const t = i / 50; if (lum[i] > 128 && lum[i - 1] <= 128 && t >= lo && t <= hi) out.push(t); }
  return out;
}
function detectBeeps(file, lo, hi) {
  const pcm = pcm8k(file); if (!pcm) return [];
  const hop = 80; const e = [];
  for (let i = 0; i + hop <= pcm.length; i += hop) {
    let c = 0, s = 0; for (let j = 0; j < hop; j++) { const ph = 2 * Math.PI * 3000 * (i + j) / SR; c += pcm[i + j] * Math.cos(ph); s += pcm[i + j] * Math.sin(ph); }
    e.push(Math.hypot(c, s) / hop);
  }
  const sorted = [...e].sort((a, b) => a - b); const thr = 0.5 * sorted[Math.floor(sorted.length * 0.995)];
  const out = []; let prev = 0;
  for (let k = 0; k < e.length; k++) { const t = k * hop / SR; if (e[k] > thr && prev <= thr && t >= lo && t <= hi) out.push(t); prev = e[k]; }
  return out;
}

const goodCache = {};
function goodPcm(key) {
  if (!goodCache[key]) goodCache[key] = pcm8k(path.join(DIR, GOOD_FMT[key][0]));
  return goodCache[key];
}

const rows = [];
for (const v of V) {
  if (process.env.ONLY && !process.env.ONLY.split(',').some((p) => v.id.startsWith(p))) continue;
  const row = { id: v.id, status: '', detail: '' };
  const t0 = Date.now();
  try {
    const file = buildVideo(v);
    const info = probe(file);
    const vs = info.streams.find((s) => s.codec_type === 'video');
    const as = info.streams.find((s) => s.codec_type === 'audio');
    row.fmt = `${vs ? vs.codec_name + ' ' + vs.width + 'x' + vs.height + ' ' + vs.avg_frame_rate : 'sem vídeo'} | ${as ? as.codec_name + ' ' + as.sample_rate + 'Hz ' + as.channels + 'ch' : 'sem áudio'}`;
    if (v.audioOnly) {
      if (!vs) { row.status = 'OK (recusou: sem imagem)'; } else row.status = 'FALHOU';
      rows.push(row); console.log(`${row.id.padEnd(34)} ${row.status}`); continue;
    }
    const dur = +info.format.duration;
    const camPcm = pcm8k(file);
    if (v.noAudio) {
      row.status = camPcm ? 'FALHOU' : 'OK (recusou: sem áudio)';
      rows.push(row); console.log(`${row.id.padEnd(34)} ${row.status}`); continue;
    }
    if (v.expect === 'short') {
      try { alignAudio(goodPcm(v.good), camPcm); row.status = 'FALHOU (aceitou vídeo curto)'; }
      catch (e) { row.status = /15 segundos/.test(e.message) ? 'OK (recusou: curto)' : 'FALHOU ' + e.message; }
      rows.push(row); console.log(`${row.id.padEnd(34)} ${row.status}`); continue;
    }
    const res = alignAudio(goodPcm(v.good), camPcm);
    if (v.expect === 'lowconf') {
      row.status = res.confidence === 'baixa' ? 'OK (recusou: confiança baixa)' : 'FALHOU (falso positivo ' + res.confidence + ')';
      row.detail = `conf=${res.confidence} pico=${res.coarse.score.toFixed(2)}`;
      rows.push(row); console.log(`${row.id.padEnd(34)} ${row.status}`); continue;
    }
    const offErr = (res.offsetSec - v.start) * 1000;
    const rateErr = res.rate - v.rate;
    const kf = keyframes(file);
    const pauses = detectPauses(camPcm, SR);
    const plan = planTakes(dur, { pauses, keyframes: kf, min: 40, max: 90 });
    const takes = plan.takes;
    const planOk = takes[0].start === 0 && Math.abs(takes.at(-1).end - dur) < 1e-6 &&
      takes.every((t, i) => (i === 0 || Math.abs(t.start - takes[i - 1].end) < 1e-9) && (takes.length === 1 || (t.end - t.start >= 40 - 1e-6 && t.end - t.start <= 90 + 1e-6)));
    const pick = takes.length === 1 ? [0] : [0, Math.floor(takes.length / 2)];
    const avErrs = []; const cnt = [];
    const goodFile = path.join(DIR, GOOD_FMT[v.good][0]);
    const flashes = flashesFor(v);
    for (const k of pick) {
      const t = takes[k];
      const out = path.join(DIR, `out_${v.id}_${k}.mp4`);
      const args = buildTakeArgs({ video: file, good: goodFile, start: t.start, end: t.end, reencode: t.reencode, sync: { offsetSec: res.offsetSec, rate: res.rate }, out, canCopyVideo: canCopyFor({ vcodec: vs.codec_name, container: info.format.format_name }) });
      run('ffmpeg', args.concat([])); // args já inclui -y e o caminho de saída
      const len = t.end - t.start;
      const lo = 0.25, hi = len - 0.25;
      const expF = flashes.filter((f) => f - t.start >= lo && f - t.start <= hi).map((f) => f - t.start);
      const detF = detectFlashes(out, lo, hi);
      const detB = detectBeeps(out, lo, hi);
      const flashOk = detF.length === expF.length && expF.every((e, i) => Math.abs(detF[i] - e) < 0.06);
      const beepOk = expF.every((e) => detB.some((b) => Math.abs(b - e) < 0.06));
      const pairedOk = flashOk && beepOk;
      if (!pairedOk) cnt.push('(não pareou)');
      let mx = 0;
      expF.forEach((e, i) => { if (!detF[i] && detF[i] !== 0) return; const b = detB.reduce((best, x) => (Math.abs(x - e) < Math.abs(best - e) ? x : best), e); mx = Math.max(mx, Math.abs(b - detF[i]) * 1000); });
      avErrs.push(detF.length && detB.length ? mx : NaN);
      cnt.push(`${detF.length}/${expF.length}`);
      if (process.env.DBG) console.log('   take', k, 'start', t.start.toFixed(3), 'end', t.end.toFixed(3), 'len', len.toFixed(3), 'hi', hi.toFixed(3), 'exp', expF.map(x=>x.toFixed(2)).join(' '), '| detF', detF.map(x=>x.toFixed(2)).join(' '), '| detB', detB.map(x=>x.toFixed(2)).join(' '));
    }
    const avMax = Math.max(...avErrs.map((x) => (isNaN(x) ? Infinity : x)));
    const syncOk = Math.abs(offErr) <= 50 && Math.abs(rateErr) <= 1e-4 && res.confidence !== 'baixa';
    const frameMs = 1000 / (vs.avg_frame_rate.includes('/') ? eval(vs.avg_frame_rate) : Number(vs.avg_frame_rate) || 25);
    const avOk = avMax <= frameMs + 20 && cnt.every((c) => /^\d+\/\d+$/.test(c) ? (() => { const [a, b] = c.split('/'); return a === b && +b > 0; })() : false);
    row.status = (planOk && syncOk && avOk) ? 'OK' : 'FALHOU';
    row.detail = `conf=${res.confidence} ${res.method} erroOff=${offErr.toFixed(1)}ms erroRate=${(rateErr * 1e6).toFixed(0)}ppm | takes=${takes.length} (${plan.mode}) | AV máx=${isFinite(avMax) ? avMax.toFixed(1) : 'sem dado'}ms flashes=${cnt.join(' ')} | ${((Date.now() - t0) / 1000).toFixed(0)}s`;
    if (!planOk) row.detail += ' | PLANO INVÁLIDO';
  } catch (e) {
    row.status = 'ERRO: ' + String(e.message).split('\n')[0];
  }
  rows.push(row);
  console.log(`${row.id.padEnd(34)} ${row.status}\n    ${row.fmt || ''}\n    ${row.detail || ''}`);
}
fs.writeFileSync(path.join(DIR, 'resultados.json'), JSON.stringify(rows, null, 2));
const falhas = rows.filter((r) => /FALHOU|ERRO/.test(r.status));
console.log(falhas.length ? `${falhas.length} caso(s) falharam` : 'Todos os casos passaram');
process.exitCode = falhas.length ? 1 : 0;
