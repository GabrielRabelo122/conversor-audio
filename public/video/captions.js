// Legenda dos cortes: junta as palavras em blocos curtos, escolhe o destaque e desenha.
// O mesmo desenho serve para a amostra na tela e para o vídeo: o que a pessoa vê é o que sai.
import { STOP, cleanSpeech } from './transcript.js';

// Palavras que quase sempre merecem destaque numa pregação.
const STRONG = new Set(`deus jesus cristo senhor pai espírito santo graça fé amor perdão salvação cruz vida verdade
esperança oração palavra bíblia evangelho igreja misericórdia paz alegria glória aleluia amém milagre coração
família nunca sempre hoje eterno vitória pecado liberdade propósito`.split(/\s+/));

const bare = (w) => w.toLowerCase().replace(/[^\p{L}\p{N}-]/gu, '');

/** Fontes da legenda. width: largura média da letra; em: tamanho no vídeo em pé; gap: folga extra entre linhas. */
export const FONTS = {
  montserrat: { label: 'Montserrat', width: 0.535, em: 88 },
  poppins: { label: 'Poppins', width: 0.515, em: 88, gap: 1.08 },
  anton: { label: 'Anton', width: 0.408, em: 104, gap: 1.12 },
  bebas: { label: 'Bebas Neue', width: 0.334, em: 126 },
  lora: { label: 'Lora', width: 0.469, em: 94 },
};
export const fontUrl = (key) => `/vendor/fonts/legenda-${key}.ttf`;
export const fontFamily = (key) => `Legenda ${key}`;

/** O que recebe destaque. */
export const MARKS = { chave: 'Palavra forte', falada: 'Palavra falada', caixa: 'Caixa na falada', nada: 'Nenhum' };
export const DEFAULT_LOOK = { font: 'montserrat', mark: 'chave', color: '#ffffff', accent: '#c6de7e', outline: true, shadow: true, band: false, upper: false, big: false };
/** Estilos prontos: um toque muda tudo. */
export const STYLES = {
  conviva: ['Conviva', {}],
  falada: ['Acompanha a fala', { font: 'poppins', mark: 'falada', accent: '#ffe600' }],
  caixa: ['Caixa', { font: 'anton', mark: 'caixa', accent: '#5f7a34', upper: true, outline: false }],
  faixa: ['Faixa', { font: 'poppins', mark: 'nada', outline: false, shadow: false, band: true }],
  limpa: ['Limpa', { mark: 'nada', outline: false }],
  classica: ['Clássica', { font: 'lora', color: '#fbf3dc', accent: '#f2b880', outline: false }],
};
export const styleLook = (key) => ({ ...DEFAULT_LOOK, ...STYLES[key][1] });
export const COLORS = [['#ffffff', 'Branco'], ['#fbf3dc', 'Creme'], ['#c6de7e', 'Verde claro'], ['#5f7a34', 'Verde musgo'], ['#ffe600', 'Amarelo'], ['#ff9d4d', 'Laranja'], ['#ff7a7a', 'Vermelho claro'], ['#6fd3ff', 'Azul'], ['#101416', 'Preto']];

export const isColor = (c) => /^#[0-9a-f]{6}$/i.test(c || '');
const luma = (c) => [1, 3, 5].reduce((s, i, k) => s + parseInt(c.slice(i, i + 2), 16) * [0.299, 0.587, 0.114][k], 0);
/** O contorno sempre contrasta com a letra: escuro em letra clara, branco em letra escura. */
export const edgeFor = (c) => (luma(c) < 90 ? '#ffffff' : '#141414');
/** Letra que se lê em cima de um fundo desta cor. */
export const inkOn = (c) => (luma(c) > 140 ? '#101416' : '#ffffff');

/** Aceita só valores conhecidos: opções guardadas de outra versão nunca quebram a legenda. */
export function cleanLook(o = {}) {
  const l = { ...DEFAULT_LOOK };
  if (Object.hasOwn(FONTS, o.font)) l.font = o.font;
  if (Object.hasOwn(MARKS, o.mark)) l.mark = o.mark;
  for (const k of ['color', 'accent']) if (isColor(o[k])) l[k] = o[k].toLowerCase();
  for (const k of ['outline', 'shadow', 'band', 'upper', 'big']) if (typeof o[k] === 'boolean') l[k] = o[k];
  return l;
}

export const LETTER = -0.01; // espaçamento entre letras: -1%
export const LINE = 0.97; // entre linhas: -3%

/**
 * Onde o logo pode ficar, em fração da imagem. No Instagram, fora das faixas que o aplicativo cobre
 * (em cima e embaixo) e que a grade do perfil corta.
 */
const LOGO_AREA = { em_pe: { left: 0.055, right: 0.055, top: 0.135, bottom: 0.17 }, deitado: { left: 0.03, right: 0.03, top: 0.05, bottom: 0.05 } };
export const LOGO_SIZES = { p: ['Pequeno', 0.75], m: ['Médio', 1], g: ['Grande', 1.4] };
const RATIO = 258 / 540; // altura ÷ largura do arquivo do logo

/**
 * Largura e canto superior esquerdo do logo. logoX e logoY vão de 0 a 1 dentro da área permitida;
 * sem escolha, fica no canto de cima, à direita.
 */
export function logoSpot(vertical, { logoX = 1, logoY = 0, logoSize = 'm' } = {}) {
  const a = LOGO_AREA[vertical ? 'em_pe' : 'deitado'];
  const width = (vertical ? 0.25 : 0.12) * (LOGO_SIZES[logoSize] || LOGO_SIZES.m)[1];
  const height = width * RATIO * (vertical ? 9 / 16 : 16 / 9);
  const unit = (v) => Math.max(0, Math.min(1, Number(v) || 0));
  return { width, height, left: a.left + unit(logoX) * (1 - a.left - a.right - width), top: a.top + unit(logoY) * (1 - a.top - a.bottom - height) };
}

/** Medidas da legenda para o formato e a fonte. y: centro do bloco. */
export function layoutFor(vertical, key = 'montserrat', big = false) {
  const f = FONTS[key] || FONTS.montserrat;
  const k = big ? 1.22 : 1;
  // Instagram: acima da faixa que o aplicativo cobre com nome, texto e botões.
  const base = vertical ? { w: 1080, h: 1920, y: 1330, em: f.em * k, room: 860 } : { w: 1920, h: 1080, y: 930, em: Math.round(f.em * 0.76 * k), room: 1240 };
  return { ...base, chars: Math.floor(base.room / (f.width * base.em)) };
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

/** words: [{start,end,text}] em segundos do corte. Devolve [{start,end,text,words}] com o destaque marcado. */
export function buildCaptions(words, { vertical = true, duration = Infinity, font, big } = {}) {
  const max = layoutFor(vertical, font, big).chars * 2 - 4;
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
  return out.filter((c) => c.end > c.start);
}

/** Palavras do bloco, com horário e destaque. Se o texto foi corrigido, o tempo é repartido pelo tamanho das palavras. */
export function timedWords(cap) {
  let on = false;
  const list = cap.text.trim().split(/\s+/).map((raw) => {
    const marks = raw.split('*').length - 1;
    const strong = on || marks > 0;
    if (marks % 2) on = !on;
    return { text: raw.replace(/\*/g, ''), strong };
  }).filter((w) => w.text);
  const same = cap.words?.length === list.length;
  const total = list.reduce((s, w) => s + w.text.length + 1, 0);
  let at = cap.start;
  return list.map((w, i) => {
    const start = same ? cap.words[i].start : at;
    at += ((cap.end - cap.start) * (w.text.length + 1)) / total;
    return { ...w, start };
  });
}

/** Índice da palavra que está sendo dita. */
const spokenAt = (words, t) => { let k = 0; words.forEach((w, i) => { if (w.start <= t + 0.02) k = i; }); return k; };

export const captionAt = (caps, t) => caps.find((c) => t >= c.start - 1e-6 && t < c.end - 1e-6) || null;

/** Momentos em que a imagem da legenda muda (para quem desenha uma imagem por vez). */
export function captionSteps(caps, look) {
  const out = [];
  for (const c of caps) {
    const cuts = look.mark === 'falada' || look.mark === 'caixa' ? timedWords(c).slice(1).map((w) => w.start).filter((t) => t > c.start && t < c.end) : [];
    [c.start, ...cuts].forEach((t, i, all) => { const end = all[i + 1] ?? c.end; if (end > t) out.push({ start: t, end, cap: c }); });
  }
  return out;
}

/** Em até duas linhas, com as larguras mais parecidas possíveis. */
export function splitLines(widths, space, room) {
  const sum = (a, b) => widths.slice(a, b).reduce((s, w) => s + w, 0) + space * Math.max(0, b - a - 1);
  const n = widths.length;
  if (n < 2 || sum(0, n) <= room) return [[0, n]];
  let best = 1;
  for (let i = 2; i < n; i++) if (Math.max(sum(0, i), sum(i, n)) < Math.max(sum(0, best), sum(best, n))) best = i;
  return [[0, best], [best, n]];
}

/** Desenha a legenda do instante t. ctx tem o tamanho de layoutFor (1080x1920 ou 1920x1080), ou escala equivalente. */
export function drawCaption(ctx, cap, t, { vertical = true, look = DEFAULT_LOOK, still = false } = {}) {
  const f = FONTS[look.font];
  const l = layoutFor(vertical, look.font, look.big);
  const words = timedWords(cap).map((w) => (look.upper ? { ...w, text: w.text.toLocaleUpperCase('pt-BR') } : w));
  if (!words.length) return;
  ctx.save();
  const setFont = (em) => { ctx.font = `${em}px "${fontFamily(look.font)}"`; if ('letterSpacing' in ctx) ctx.letterSpacing = `${em * LETTER}px`; };
  let em = l.em;
  setFont(em);
  let sizes = words.map((w) => ctx.measureText(w.text).width);
  let space = ctx.measureText(' ').width * (look.mark === 'caixa' ? 1.45 : 1);
  const lines = splitLines(sizes, space, l.room);
  const width = ([a, b]) => sizes.slice(a, b).reduce((s, w) => s + w, 0) + space * (b - a - 1);
  // Linha comprida demais encolhe em vez de sair da tela.
  const fit = Math.min(1, l.room / Math.max(...lines.map(width)));
  if (fit < 1) { em *= fit; setFont(em); sizes = sizes.map((w) => w * fit); space *= fit; }
  // Entrada discreta: cresce de 92% a 100% em 90 ms.
  const pop = still ? 1 : 0.92 + 0.08 * Math.min(1, Math.max(0, (t - cap.start) / 0.09));
  ctx.translate(l.w / 2, l.y);
  ctx.scale(pop, pop);
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  ctx.lineJoin = 'round';
  const step = em * LINE * (f.gap || 1) * (look.mark === 'caixa' ? 1.18 : look.band ? 1.3 : 1);
  const spoken = spokenAt(words, t);
  const spots = [];
  lines.forEach((ln, i) => {
    const y = (i - (lines.length - 1) / 2) * step + em * 0.35;
    let x = -width(ln) / 2;
    if (look.band) {
      ctx.fillStyle = luma(look.color) < 90 ? 'rgb(255 255 255 / .86)' : 'rgb(12 16 8 / .74)';
      ctx.beginPath(); ctx.roundRect(x - em * 0.32, y - em * 0.98, width(ln) + em * 0.64, em * 1.3, em * 0.2); ctx.fill();
    }
    for (let k = ln[0]; k < ln[1]; k++) { spots.push({ x, y, k }); x += sizes[k] + space; }
  });
  const isOn = (k) => (look.mark === 'chave' ? words[k].strong : look.mark === 'falada' || look.mark === 'caixa' ? k === spoken : false);
  if (look.shadow) {
    // Uma passada só para a sombra, por baixo: a letra continua nítida.
    ctx.save();
    const scale = ctx.getTransform().a;
    ctx.shadowColor = luma(look.color) < 90 ? 'rgb(255 255 255 / .8)' : 'rgb(0 0 0 / .72)';
    ctx.shadowBlur = em * 0.2 * scale;
    ctx.shadowOffsetY = em * 0.06 * scale;
    ctx.fillStyle = look.color;
    for (const { x, y, k } of spots) ctx.fillText(words[k].text, x, y);
    ctx.restore();
  }
  for (const { x, y, k } of spots) {
    const on = isOn(k);
    const box = on && look.mark === 'caixa';
    if (box) { ctx.fillStyle = look.accent; ctx.beginPath(); ctx.roundRect(x - em * 0.15, y - em * 0.94, sizes[k] + em * 0.3, em * 1.16, em * 0.15); ctx.fill(); }
    const paint = box ? inkOn(look.accent) : on ? look.accent : look.color;
    if (look.outline && !box) { ctx.lineWidth = em * 0.14; ctx.strokeStyle = edgeFor(paint); ctx.strokeText(words[k].text, x, y); }
  }
  // Letras por último, para o contorno de uma palavra não cobrir a vizinha.
  for (const { x, y, k } of spots) {
    const on = isOn(k);
    ctx.fillStyle = on && look.mark === 'caixa' ? inkOn(look.accent) : on ? look.accent : look.color;
    ctx.fillText(words[k].text, x, y);
  }
  ctx.restore();
}
