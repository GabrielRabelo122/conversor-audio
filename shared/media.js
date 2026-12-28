// Leitura de metadados e argumentos do FFmpeg. Módulo puro, usado igual pelo servidor e pelo navegador.
import { FORMATS } from './planner.js';

const LOSSLESS_CODECS = new Set(['flac', 'alac', 'wavpack', 'ape', 'tta', 'tak', 'mlp', 'truehd']);

export class MediaError extends Error {}

/** run(args) executa o ffprobe no arquivo (sem o caminho) e devolve a saída em texto. */
export async function describeAudio(run) {
  let data;
  try {
    data = JSON.parse(await run(['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams']));
  } catch {
    data = null;
  }
  if (!data?.streams?.length) throw new MediaError('Não foi possível ler este arquivo. Verifique se é um áudio válido.');

  const streams = data.streams || [];
  const audio = streams.find((s) => s.codec_type === 'audio');
  if (!audio) throw new MediaError('O arquivo não tem faixa de áudio.');

  const format = data.format || {};
  const codec = (audio.codec_name || '').toLowerCase();
  const lossless = LOSSLESS_CODECS.has(codec) || codec.startsWith('pcm_');
  let duration = parseFloat(audio.duration || format.duration) || 0;
  // ADTS bruto não tem duração no cabeçalho: o ffprobe estima pela taxa (erro de ~2%).
  if (format.format_name === 'aac') duration = (await packetDuration(run)) || duration;
  const sizeBytes = Number(format.size) || 0;

  let sourceKbps = null;
  if (!lossless) {
    const br = Number(audio.bit_rate) || Number(format.bit_rate) || 0;
    if (br > 0) sourceKbps = br / 1000;
    else if (duration > 0 && sizeBytes > 0) sourceKbps = (sizeBytes * 8) / duration / 1000;
  }

  const cover = streams.find((s) => s.codec_type === 'video' && s.disposition?.attached_pic === 1);
  const coverBytes = cover ? await readCoverBytes(run, cover.index) : 0;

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
async function packetDuration(run) {
  try {
    const out = await run(['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'packet=duration_time', '-of', 'csv=p=0']);
    return out.split('\n').reduce((sum, line) => sum + (parseFloat(line) || 0), 0);
  } catch {
    return 0;
  }
}

// Tamanho da capa embutida (um único pacote na prática).
async function readCoverBytes(run, streamIndex) {
  try {
    const out = await run(['-v', 'error', '-select_streams', String(streamIndex), '-show_entries', 'packet=size', '-of', 'csv=p=0']);
    return out.split('\n').reduce((sum, line) => sum + (parseInt(line, 10) || 0), 0);
  } catch {
    return 0;
  }
}

export function outputName(name, ext, settings) {
  const base = name.replace(/\.[^.]+$/, '') || 'audio';
  const suffix = settings.targetMB ? ' (compactado)' : ' (convertido)';
  return `${base}${suffix}.${ext}`;
}

// Monta os argumentos do FFmpeg a partir do plano. Nada vem do usuário como texto de comando.
export function encodeArgs(plan, inputPath, outputPath) {
  const f = FORMATS[plan.format];
  const args = ['-i', inputPath, '-map', '0:a:0'];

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
      throw new Error(`Formato sem codificador com perda: ${plan.format}`);
  }
}
