// Divide a conversão para MP3 em pedaços que podem rodar ao mesmo tempo, e emenda sem costura:
// cada pedaço começa alguns quadros antes (aquecimento do codificador), e esses quadros são descartados.
const FRAME = 1152; // amostras por quadro (MPEG-1 camada 3)
const LEAD = 12;

/** Em quantos pedaços dividir e quantos motores usar, ou null se não vale a pena ou não é seguro. */
export function canSplit(plan, meta, cores) {
  if (plan.format !== 'mp3' || !/^pcm_|^(flac|aac|mp3|opus|vorbis)$/.test(meta?.codec || '') || meta.duration < 60 || meta.channels > 2) return null;
  if (![44100, 48000].includes(plan.sampleRate) || meta.sampleRate !== plan.sampleRate || cores < 2) return null;
  const engines = Math.max(2, Math.min(4, cores - 1));
  // Pedaços de até 2 minutos: pouca memória, mesmo num áudio de várias horas.
  return { engines, count: Math.max(engines, Math.ceil(meta.duration / 120)) };
}

export function planParts(duration, sampleRate, count) {
  const frames = Math.ceil((duration * sampleRate) / FRAME);
  return Array.from({ length: count }, (_, i) => {
    const from = Math.floor((frames * i) / count);
    const to = i === count - 1 ? Infinity : Math.floor((frames * (i + 1)) / count);
    const lead = Math.min(LEAD, from);
    return { lead, count: to - from, start: ((from - lead) * FRAME) / sampleRate, length: to === Infinity ? null : ((to - from + lead + 4) * FRAME) / sampleRate };
  });
}

export function partArgs(plan, input, out) {
  return [
    '-f', 's16le', '-ar', String(plan.sampleRate), '-ac', String(plan.channels), '-i', input, '-map', '0:a:0', '-map_metadata', '-1', '-c:a', 'libmp3lame', '-b:a', `${plan.bitrateKbps}k`,
    '-reservoir', '0', // cada quadro independente: dá para emendar
    '-ac', String(plan.channels), '-ar', String(plan.sampleRate), '-id3v2_version', '0', '-write_xing', '0', '-f', 'mp3', out,
  ];
}

const KBPS = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const RATES = [44100, 48000, 32000];

/** Fica só com os quadros do pedaço, sem o aquecimento. */
export function sliceFrames(bytes, { lead, count }) {
  let at = 0;
  let from = 0;
  for (let n = 0; at + 4 <= bytes.length && n < lead + count; n++) {
    if (n === lead) from = at;
    if (bytes[at] !== 0xff || (bytes[at + 1] & 0xfe) !== 0xfa) throw new Error('Quadro MP3 inesperado.');
    const kbps = KBPS[bytes[at + 2] >> 4];
    const rate = RATES[(bytes[at + 2] >> 2) & 3];
    if (!kbps || !rate) throw new Error('Quadro MP3 inesperado.');
    at += Math.floor((144000 * kbps) / rate) + ((bytes[at + 2] >> 1) & 1);
  }
  return bytes.slice(from, Math.min(at, bytes.length));
}
