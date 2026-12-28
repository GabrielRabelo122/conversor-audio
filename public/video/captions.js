// Legenda dos cortes: junta as palavras em blocos curtos, escolhe o destaque e escreve no formato ASS,
// que o FFmpeg desenha no vídeo. Módulo puro.
import { STOP, cleanSpeech } from './transcript.js';

// Palavras que quase sempre merecem destaque numa pregação.
const STRONG = new Set(`deus jesus cristo senhor pai espírito santo graça fé amor perdão salvação cruz vida verdade
esperança oração palavra bíblia evangelho igreja misericórdia paz alegria glória aleluia amém milagre coração
família nunca sempre hoje eterno vitória pecado liberdade propósito`.split(/\s+/));

const bare = (w) => w.toLowerCase().replace(/[^\p{L}\p{N}-]/gu, '');

/** Fontes da legenda. win: altura da linha usada pelo ASS; width: largura média da letra; em: tamanho no vídeo em pé; gap: folga extra entre linhas. */
export const FONTS = {
  montserrat: { label: 'Montserrat', family: 'Legenda NOM', win: 1.562, width: 0.535, em: 88 },
  poppins: { label: 'Poppins', family: 'Legenda POP', win: 1.762, width: 0.515, em: 88, gap: 1.08 },
  anton: { label: 'Anton', family: 'Legenda TNA', win: 1.7334, width: 0.408, em: 104, gap: 1.12 },
  bebas: { label: 'Bebas Neue', family: 'Legenda BEB', win: 1.3, width: 0.334, em: 126 },
  lora: { label: 'Lora', family: 'Legenda ROL', win: 1.5, width: 0.469, em: 94 },
};
export const fontUrl = (key) => `/vendor/fonts/legenda-${key}.ttf`;
export const DEFAULT_LOOK = { font: 'montserrat', outline: true, shadow: true, color: '#ffffff', accent: '#ffc04d' };
export const COLORS = [['#ffffff', 'Branco'], ['#ffc04d', 'Âmbar'], ['#ffe600', 'Amarelo'], ['#7be0a4', 'Verde'], ['#6fd3ff', 'Azul'], ['#ff8f7a', 'Coral'], ['#101416', 'Preto']];

export const isColor = (c) => /^#[0-9a-f]{6}$/i.test(c || '');
const luma = (c) => [1, 3, 5].reduce((s, i, k) => s + parseInt(c.slice(i, i + 2), 16) * [0.299, 0.587, 0.114][k], 0);
/** O contorno sempre contrasta com a letra: escuro em letra clara, branco em letra escura. */
export const edgeFor = (c) => (luma(c) < 90 ? '#ffffff' : '#141414');
/** #rrggbb no formato do ASS (&HBBGGRR&). */
const assColor = (c) => `&H${c.slice(5, 7)}${c.slice(3, 5)}${c.slice(1, 3)}&`.toUpperCase();

export const LETTER = -0.01; // espaçamento entre letras: -1%
export const LINE = 0.97; // entre linhas: -3%

/**
 * Lugar do logo, em fração da imagem: canto de cima, à direita.
 * No Instagram ele desce para não ficar embaixo da faixa do aplicativo nem ser cortado na grade do perfil.
 */
export const logoSpot = (vertical) => (vertical ? { width: 0.25, right: 0.055, top: 0.135 } : { width: 0.12, right: 0.03, top: 0.05 });

/** Medidas da legenda para o formato e a fonte. y: centro do bloco. */
export function layoutFor(vertical, key = 'montserrat') {
  const f = FONTS[key] || FONTS.montserrat;
  // Instagram: acima da faixa que o aplicativo cobre com nome, texto e botões.
  const base = vertical ? { w: 1080, h: 1920, y: 1330, em: f.em, room: 860 } : { w: 1920, h: 1080, y: 930, em: Math.round(f.em * 0.76), room: 1240 };
  return { ...base, chars: Math.floor(base.room / (f.width * base.em)) };
}

/** Quebra em até duas linhas equilibradas. */
export function wrapLines(text, max) {
  const t = text.trim();
  if (t.replace(/\*/g, '').length <= max) return [t];
  const words = t.split(/\s+/);
  let best = [t];
  let bestLen = Infinity;
  for (let i = 1; i < words.length; i++) {
    const a = words.slice(0, i).join(' ');
    const b = words.slice(i).join(' ');
    const len = Math.max(a.replace(/\*/g, '').length, b.replace(/\*/g, '').length);
    if (len < bestLen) { bestLen = len; best = [a, b]; }
  }
  return best;
}

/** Marca com *asteriscos* a palavra mais forte do bloco, se houver uma. */
export function markStrong(text) {
  const words = text.split(' ');
  let pick = -1;
  let top = 0;
  words.forEach((w, i) => {
    const b = bare(w);
    const score = STRONG.has(b) ? 20 + b.length : (b.length >= 6 && !STOP.has(b) ? b.length : 0);
    if (score > top) { top = score; pick = i; }
  });
  if (pick < 0) return text;
  words[pick] = words[pick].replace(/^([^\p{L}\p{N}]*)(.*?)([^\p{L}\p{N}]*)$/u, '$1*$2*$3');
  return words.join(' ');
}

/** words: [{start,end,text}] em segundos do corte. Devolve [{start,end,text}] com o destaque marcado. */
export function buildCaptions(words, { vertical = true, duration = Infinity, font } = {}) {
  const max = layoutFor(vertical, font).chars * 2 - 4;
  const out = [];
  let cur = null;
  const flush = () => { if (cur) out.push(cur); cur = null; };
  for (const w of words) {
    const text = cleanSpeech(w.text);
    if (!text || w.start >= duration) continue;
    const start = Math.max(0, w.start);
    const end = Math.min(duration, Math.max(w.end, start + 0.12));
    if (cur && (start - cur.end > 0.45 || (cur.text + ' ' + text).length > max)) flush();
    if (cur) { cur.text += ' ' + text; cur.end = end; cur.words.push({ start, end, text }); } else cur = { start, end, text, words: [{ start, end, text }] };
    if (/[.!?…]["”’)]*$/.test(text) || (/[,;:]$/.test(text) && cur.text.length > max * 0.55)) flush();
  }
  flush();
  // Palavra sozinha fica feia: ela puxa as duas últimas do bloco anterior, se for a mesma frase.
  for (let i = 1; i < out.length; i++) {
    const [a, b] = [out[i - 1], out[i]];
    if (b.words.length > 1 || a.words.length < 4 || b.start - a.end > 0.45 || /[.!?…,;:]["”’)]*$/.test(a.text)) continue;
    b.words.unshift(...a.words.splice(-2));
    for (const c of [a, b]) Object.assign(c, { start: c.words[0].start, end: c.words.at(-1).end, text: c.words.map((w) => w.text).join(' ') });
  }
  // Sem piscar: cada bloco fica até o próximo, quando a pausa é curta, e dura o bastante para ler.
  out.forEach((c, i) => {
    const next = out[i + 1]?.start ?? duration;
    c.end = Math.min(next, next - c.end < 0.5 ? next : Math.max(c.end + 0.2, c.start + 0.9));
    if (!Number.isFinite(c.end)) c.end = c.start + 1.5;
    c.text = markStrong(c.text);
  });
  return out.filter((c) => c.end > c.start).map(({ start, end, text }) => ({ start, end, text }));
}

const time = (s) => {
  const cs = Math.max(0, Math.round(s * 100));
  return `${Math.floor(cs / 360000)}:${String(Math.floor(cs / 6000) % 60).padStart(2, '0')}:${String(Math.floor(cs / 100) % 60).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
};
// Chaves e barras são comandos no ASS: o texto da pessoa nunca pode virar comando.
const safe = (t) => t.replace(/[{}\\]/g, '').replace(/\s+/g, ' ');

export function toAss(captions, { vertical = true, look = DEFAULT_LOOK } = {}) {
  const f = FONTS[look.font] || FONTS.montserrat;
  const s = layoutFor(vertical, look.font);
  const base = isColor(look.color) ? look.color : DEFAULT_LOOK.color;
  const accent = isColor(look.accent) ? look.accent : DEFAULT_LOOK.accent;
  const dark = assColor(luma(base) < 90 ? '#ffffff' : '#000000'); // letra escura ganha brilho claro no lugar da sombra
  const paint = (c) => `{\\c${assColor(c)}\\3c${assColor(edgeFor(c))}}`;
  const events = [];
  for (const c of captions) {
    const lines = wrapLines(safe(c.text), s.chars);
    const longest = Math.max(...lines.map((l) => l.replace(/\*/g, '').length));
    const fit = Math.min(1, (s.chars + 1) / longest); // palavra comprida demais encolhe em vez de sair da tela
    const em = s.em * fit;
    let on = false;
    lines.forEach((line, i) => {
      const y = Math.round(s.y + (i - (lines.length - 1) / 2) * em * LINE * (f.gap || 1));
      const lead = paint(on ? accent : base); // destaque que continua da linha de cima
      const body = lead + line.replace(/\*/g, () => { on = !on; return paint(on ? accent : base); });
      const tags = `\\fs${(em * f.win).toFixed(1)}\\fscx92\\fscy92\\t(0,90,\\fscx100\\fscy100)`;
      const at = `${time(c.start)},${time(c.end)},L,,0,0,0,,`;
      // A sombra é uma cópia preta e desfocada, por baixo: a letra continua nítida.
      if (look.shadow) events.push(`Dialogue: 0,${at}{\\pos(${s.w / 2},${y + Math.round(em * 0.06)})${tags}\\c${dark}\\3c${dark}\\alpha&H50&\\bord${(em * 0.05).toFixed(1)}\\blur${(em * 0.09).toFixed(1)}}${line.replace(/\*/g, '')}`);
      events.push(`Dialogue: 1,${at}{\\pos(${s.w / 2},${y})${tags}}${body}`);
    });
  }
  return `[Script Info]
ScriptType: v4.00+
PlayResX: ${s.w}
PlayResY: ${s.h}
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: L,${f.family},${s.em},&H00FFFFFF,&H00FFFFFF,&H00141414,&H00000000,0,0,0,0,100,100,${(s.em * LETTER).toFixed(2)},0,1,${look.outline ? (s.em * 0.07).toFixed(1) : 0},0,5,0,0,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${events.join('\n')}
`;
}
