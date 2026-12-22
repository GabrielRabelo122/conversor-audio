import os from 'node:os';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { FORMATS } from '../shared/planner.js';

const execFileAsync = promisify(execFile);
export const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
export const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';

const LOSSLESS_CODECS = new Set(['flac', 'alac', 'wavpack', 'ape', 'tta', 'tak', 'mlp', 'truehd']);

export class MediaError extends Error {}

export async function checkFfmpeg() {
  try {
    const { stdout } = await execFileAsync(FFMPEG, ['-version']);
    const version = stdout.split('\n')[0].replace('ffmpeg version ', '').split(' ')[0];
    await execFileAsync(FFPROBE, ['-version']);
    return { ok: true, version };
  } catch (err) {
    return { ok: false, error: err.code === 'ENOENT' ? 'FFmpeg não encontrado no sistema.' : String(err.message) };
  }
}

// Lê metadados do primeiro fluxo de áudio. Não decodifica o arquivo: é rápido mesmo com 800 MB.
export async function probe(filePath) {
  let data;
  try {
    const { stdout } = await execFileAsync(FFPROBE, [
      '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', filePath,
    ], { maxBuffer: 32 * 1024 * 1024 });
    data = JSON.parse(stdout);
  } catch {
    throw new MediaError('Não foi possível ler este arquivo. Verifique se é um áudio válido.');
  }

  const streams = data.streams || [];
  const audio = streams.find((s) => s.codec_type === 'audio');
  if (!audio) throw new MediaError('O arquivo não tem faixa de áudio.');

  const format = data.format || {};
  const codec = (audio.codec_name || '').toLowerCase();
  const lossless = LOSSLESS_CODECS.has(codec) || codec.startsWith('pcm_');
  let duration = parseFloat(audio.duration || format.duration) || 0;
  // ADTS bruto não tem duração no cabeçalho: o ffprobe estima pela taxa (erro de ~2%).
  if (format.format_name === 'aac') duration = (await packetDuration(filePath)) || duration;
  const sizeBytes = Number(format.size) || 0;

  let sourceKbps = null;
  if (!lossless) {
    const br = Number(audio.bit_rate) || Number(format.bit_rate) || 0;
    if (br > 0) sourceKbps = br / 1000;
    else if (duration > 0 && sizeBytes > 0) sourceKbps = (sizeBytes * 8) / duration / 1000;
  }

  const cover = streams.find((s) => s.codec_type === 'video' && s.disposition?.attached_pic === 1);
  const coverBytes = cover ? await readCoverBytes(filePath, cover.index) : 0;

  const tags = pickTags({ ...(format.tags || {}), ...(audio.tags || {}) });

  return {
    duration,
    sizeBytes,
    formatName: format.format_long_name || format.format_name || '',
    codec,
    codecLong: audio.codec_long_name || codec,
    sampleRate: Number(audio.sample_rate) || null,
    channels: Number(audio.channels) || 2,
    channelLayout: audio.channel_layout || null,
    bitDepth: Number(audio.bits_per_raw_sample) || (Number(audio.bits_per_sample) || null),
    lossless,
    sourceKbps,
    hasCover: !!cover,
    coverBytes,
    tags,
  };
}

function pickTags(t) {
  const lower = {};
  for (const [k, v] of Object.entries(t)) lower[k.toLowerCase()] = v;
  const out = {};
  for (const key of ['title', 'artist', 'album', 'date', 'genre']) {
    if (lower[key]) out[key] = String(lower[key]).slice(0, 200);
  }
  return out;
}

// Soma a duração dos pacotes de áudio: exata para ADTS, sem decodificar.
export async function packetDuration(filePath) {
  try {
    const { stdout } = await execFileAsync(FFPROBE, [
      '-v', 'error', '-select_streams', 'a:0',
      '-show_entries', 'packet=duration_time', '-of', 'csv=p=0', filePath,
    ], { maxBuffer: 256 * 1024 * 1024 });
    const total = stdout.split('\n').reduce((sum, line) => sum + (parseFloat(line) || 0), 0);
    return total > 0 ? total : 0;
  } catch {
    return 0;
  }
}

// Soma o tamanho dos pacotes da capa embutida (um único pacote na prática).
async function readCoverBytes(filePath, streamIndex) {
  try {
    const { stdout } = await execFileAsync(FFPROBE, [
      '-v', 'error', '-select_streams', String(streamIndex),
      '-show_entries', 'packet=size', '-of', 'csv=p=0', filePath,
    ], { maxBuffer: 1024 * 1024 });
    return stdout.split('\n').reduce((sum, line) => sum + (Number(line) || 0), 0);
  } catch {
    return 0;
  }
}

// Monta os argumentos do FFmpeg a partir do plano. Nada vem do usuário como texto de comando.
export function buildArgs(plan, inputPath, outputPath) {
  const f = FORMATS[plan.format];
  const args = [
    '-hide_banner', '-nostdin', '-y', '-loglevel', 'error',
    '-progress', 'pipe:1', '-nostats',
    '-i', inputPath,
    '-map', '0:a:0',
  ];

  if (plan.keepMetadata) {
    args.push('-map_metadata', '0', '-map_chapters', '0');
  } else {
    args.push('-map_metadata', '-1', '-map_chapters', '-1');
  }
  if (plan.keepCover) {
    args.push('-map', '0:v:0?', '-c:v', 'copy', '-disposition:v:0', 'attached_pic');
  }

  if (f.lossless) {
    if (plan.format === 'flac') {
      args.push('-c:a', 'flac', '-compression_level', '8');
    } else {
      args.push('-c:a', plan.pcmCodec);
    }
  } else {
    args.push(...encoderArgs(plan));
  }

  args.push('-ac', String(plan.channels));
  if (plan.sampleRate) args.push('-ar', String(plan.sampleRate));
  args.push('-f', f.muxer, outputPath);
  return args;
}

function encoderArgs(plan) {
  const k = `${plan.bitrateKbps}k`;
  switch (plan.format) {
    case 'mp3':
      return ['-c:a', 'libmp3lame', '-b:a', k, '-id3v2_version', '3'];
    case 'm4a':
    case 'aac':
      return ['-c:a', 'aac', '-b:a', k, '-movflags', '+faststart'];
    case 'ogg':
      return ['-c:a', 'libvorbis', '-b:a', k];
    case 'opus':
      return ['-c:a', 'libopus', '-b:a', k, '-vbr', 'constrained', '-application', 'audio'];
    default:
      throw new MediaError(`Formato sem codificador com perda: ${plan.format}`);
  }
}

// Executa o FFmpeg e reporta progresso. Retorna { promise, cancel }.
// onProgress recebe { fraction, speed, outSeconds }.
export function runEncode(args, { durationSec, onProgress }) {
  const child = spawn(FFMPEG, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderrTail = '';
  let stdoutBuf = '';
  let cancelled = false;
  let lastEmit = 0;
  const state = { speed: null, outSeconds: 0 };

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk;
    let idx;
    while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, idx).trim();
      stdoutBuf = stdoutBuf.slice(idx + 1);
      const eq = line.indexOf('=');
      if (eq === -1) continue;
      const key = line.slice(0, eq);
      const val = line.slice(eq + 1);
      if (key === 'out_time_us' && val !== 'N/A') {
        state.outSeconds = Number(val) / 1e6;
      } else if (key === 'speed' && val !== 'N/A') {
        state.speed = parseFloat(val) || null;
      } else if (key === 'progress') {
        const now = Date.now();
        if (val === 'end' || now - lastEmit > 200) {
          lastEmit = now;
          const fraction = durationSec > 0 ? Math.min(1, state.outSeconds / durationSec) : 0;
          onProgress?.({ fraction: val === 'end' ? 1 : fraction, speed: state.speed, outSeconds: state.outSeconds });
        }
      }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderrTail = (stderrTail + chunk).slice(-4000);
  });

  const promise = new Promise((resolve, reject) => {
    child.on('error', (err) => reject(new MediaError(err.code === 'ENOENT' ? 'FFmpeg não encontrado.' : err.message)));
    child.on('close', (code, signal) => {
      if (cancelled) return reject(new CancelledError());
      if (code === 0) return resolve();
      const msg = stderrTail.trim().split('\n').slice(-3).join(' ') || `FFmpeg terminou com código ${code ?? signal}`;
      reject(new MediaError(msg));
    });
  });

  return {
    promise,
    cancel() {
      cancelled = true;
      child.kill('SIGKILL');
    },
  };
}

export class CancelledError extends Error {
  constructor() {
    super('Conversão cancelada.');
    this.name = 'CancelledError';
  }
}

const PEAK_RATE = 8000;
export const PEAK_BINS = 1200;

/**
 * Forma de onda para a tela: até PEAK_BINS picos de 0 a 100, relativos ao ponto mais alto.
 * Decodifica em streaming (memória constante) e com prioridade baixa, para não atrasar as conversões.
 */
export function readPeaks(filePath, durationSec, { signal } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(FFMPEG, ['-v', 'error', '-nostdin', '-threads', '1', '-i', filePath, '-map', '0:a:0', '-vn',
      '-ac', '1', '-ar', String(PEAK_RATE), '-f', 's16le', 'pipe:1'], { stdio: ['ignore', 'pipe', 'ignore'], signal });
    try { os.setPriority(child.pid, 15); } catch { /* sem suporte: segue na prioridade normal */ }
    // Blocos menores que o necessário: a duração do cabeçalho pode estar errada. No fim, junta em PEAK_BINS.
    const block = Math.max(1, Math.floor(((durationSec || 3600) * PEAK_RATE) / (PEAK_BINS * 4)));
    const fine = [];
    let max = 0;
    let count = 0;
    let odd = null;
    child.stdout.on('data', (chunk) => {
      const buf = odd ? Buffer.concat([odd, chunk]) : chunk;
      const end = buf.length - (buf.length % 2);
      odd = end < buf.length ? buf.subarray(end) : null;
      for (let i = 0; i < end; i += 2) {
        const v = Math.abs(buf.readInt16LE(i));
        if (v > max) max = v;
        if (++count === block) { fine.push(max); max = 0; count = 0; }
      }
    });
    child.on('error', reject);
    child.on('close', () => {
      if (count) fine.push(max);
      if (!fine.length) return reject(new MediaError('Não foi possível ler a forma de onda.'));
      const bins = Math.min(PEAK_BINS, fine.length);
      const peaks = Array.from({ length: bins }, (_, i) => {
        let m = 0;
        const to = Math.max(Math.floor((i * fine.length) / bins) + 1, Math.floor(((i + 1) * fine.length) / bins));
        for (let k = Math.floor((i * fine.length) / bins); k < to; k++) if (fine[k] > m) m = fine[k];
        return m;
      });
      const top = peaks.reduce((a, b) => Math.max(a, b), 1);
      resolve(peaks.map((p) => Math.round((100 * p) / top)));
    });
  });
}
