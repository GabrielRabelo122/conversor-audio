import os from 'node:os';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { MediaError, describeAudio, encodeArgs } from '../shared/media.js';

export { MediaError };

const execFileAsync = promisify(execFile);
export const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
export const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';

// O resultado bom fica guardado: a hospedagem consulta a saúde a toda hora, e abrir o FFmpeg
// a cada consulta, com o processador ocupado, demorava a ponto de o servidor ser reiniciado.
let healthy = null;
export async function checkFfmpeg() {
  if (healthy) return healthy;
  try {
    const { stdout } = await execFileAsync(FFMPEG, ['-version']);
    const version = stdout.split('\n')[0].replace('ffmpeg version ', '').split(' ')[0];
    await execFileAsync(FFPROBE, ['-version']);
    healthy = { ok: true, version };
    return healthy;
  } catch (err) {
    return { ok: false, error: err.code === 'ENOENT' ? 'FFmpeg não encontrado no sistema.' : String(err.message) };
  }
}

// Lê metadados do primeiro fluxo de áudio. Não decodifica o arquivo: é rápido mesmo com 800 MB.
export function probe(filePath) {
  return describeAudio(async (args) => (await execFileAsync(FFPROBE, [...args, filePath], { maxBuffer: 256 * 1024 * 1024 })).stdout);
}

// Nada vem do usuário como texto de comando.
export function buildArgs(plan, inputPath, outputPath) {
  return ['-hide_banner', '-nostdin', '-y', '-loglevel', 'error', '-progress', 'pipe:1', '-nostats', ...encodeArgs(plan, inputPath, outputPath)];
}

// Executa o FFmpeg e reporta progresso. Retorna { promise, cancel }.
// onProgress recebe { fraction, speed, outSeconds }.
export function runEncode(args, { durationSec, onProgress }) {
  const child = spawn(FFMPEG, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  lowerPriority(child.pid, 10); // o servidor continua respondendo enquanto converte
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

function lowerPriority(pid, level) {
  try { os.setPriority(pid, level); } catch { /* sem suporte: segue na prioridade normal */ }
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
    lowerPriority(child.pid, 15);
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
