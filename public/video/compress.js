// Contas da compressão de vídeo: quantos bits por segundo, que tamanho de imagem e quanto o arquivo vai pesar.

export const SIZES = { igual: 'Como está', leve: 'Menor', bem: 'Bem menor', limite: 'Até um limite' };

// Bits por ponto da imagem (a 30 quadros) e a maior fatia do original que cada opção pode ocupar.
const LEVELS = { leve: { bpp: 0.07, share: 0.6 }, bem: { bpp: 0.035, share: 0.35 } };
const STEPS = [1080, 720, 480, 360];
const MIN_BPP = 0.03;      // abaixo disso a imagem quadricula: melhor diminuir a imagem
const MIN_VIDEO = 120000;
const FILL = 0.94;         // folga para o arquivo não passar do limite

/** `height` é sempre o lado menor da imagem (1080p), em pé ou deitada. 0 = não muda. */
export function planVideo({ size, duration, width = 1920, height = 1080, hasAudio = true }, { mode, targetMB, height: chosen = 0 }) {
  if (!duration || !size) return null;
  const small = Math.min(width, height);
  const points = (h) => width * height * (h / small) ** 2 * 30;
  const wanted = chosen && chosen < small ? chosen : small;
  const total = (size * 8) / duration;
  const cap = mode === 'limite' ? Math.min(total * 0.95, (targetMB * 8e6 * FILL) / duration) : Infinity;
  const audio = !hasAudio ? 0 : cap < 500000 ? 64000 : cap < 1500000 ? 96000 : 128000;
  let out = wanted;
  let video;
  if (mode === 'limite') {
    video = Math.min(cap - audio, points(wanted) * 0.13);
    if (!chosen) out = [small, ...STEPS.filter((s) => s < small)].find((s) => video >= points(s) * MIN_BPP) ?? Math.min(small, STEPS.at(-1));
  } else {
    const { bpp, share } = LEVELS[mode];
    video = Math.min(points(wanted) * bpp, total * share - audio);
  }
  const tooSmall = video < MIN_VIDEO;
  video = Math.round(Math.max(MIN_VIDEO, video));
  const bytes = Math.round(((video + audio) * duration) / 8);
  let note = '';
  if (tooSmall) note = mode === 'limite' ? 'Este limite é pequeno demais para a duração do vídeo. O arquivo pode passar dele.' : 'Este vídeo já é bem leve. Comprimir mais quase não compensa.';
  else if (video < points(out) * MIN_BPP) note = 'A imagem vai perder qualidade para ficar deste tamanho.';
  else if (out < wanted) note = `Para caber no limite, a imagem passa para ${out}p.`;
  return { videoBitrate: video, audioBitrate: audio, height: out < small ? out : 0, bytes, note };
}
