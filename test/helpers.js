import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

export function fixture(name) {
  return path.join(FIXTURES, name);
}

export function tmpDir(prefix = 'conv-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// Lê informações de um arquivo gerado pelo conversor via ffprobe (verificação independente).
export function ffprobeInfo(file) {
  const out = execFileSync('ffprobe', [
    '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file,
  ], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const data = JSON.parse(out);
  const audio = data.streams.find((s) => s.codec_type === 'audio');
  let duration = Number(data.format.duration);
  if (data.format.format_name === 'aac') {
    // ADTS bruto: duração real pela soma dos pacotes (o cabeçalho não traz duração)
    const sums = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a:0',
      '-show_entries', 'packet=duration_time', '-of', 'csv=p=0', file], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    duration = sums.split('\n').reduce((s, l) => s + (parseFloat(l) || 0), 0);
  }
  return {
    codec: audio.codec_name,
    sampleRate: Number(audio.sample_rate),
    channels: audio.channels,
    bitsPerSample: Number(audio.bits_per_raw_sample || audio.bits_per_sample) || null,
    duration,
    size: Number(data.format.size),
    formatName: data.format.format_name,
    tags: data.format.tags || {},
    hasCover: data.streams.some((s) => s.codec_type === 'video' && s.disposition?.attached_pic === 1),
    streams: data.streams.length,
  };
}

export async function waitFor(fn, { timeoutMs = 300_000, intervalMs = 150 } = {}) {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error('Tempo esgotado aguardando condição');
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}
