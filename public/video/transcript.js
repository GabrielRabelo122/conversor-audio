// Funções puras sobre a transcrição: fins de frase, trecho de cada take, título por palavras-chave.
// Segmento: { start, end, text } em segundos.

const STOP = new Set(`
a o as os um uma uns umas de do da dos das em no na nos nas por para pra com sem sob sobre entre
e ou mas que se não nao sim já ja é eh ele ela eles elas você voce vocês voces eu nós nos me te lhe
seu sua seus suas meu minha meus minhas nosso nossa dele dela deles delas isso isto isso aquilo esse essa
este esta esses essas aquele aquela aqui ali lá la aí ai então entao também tambem porque pq quando como
mais menos muito muita muitos muitas pouco pouca já ainda agora depois antes assim só so tipo né ne
tá ta está estava foram foi ser são sao era será sera ter tem tinha vai vou vamos fazer faz fez feito
gente coisa coisas hoje ontem aí onde qual quais quem cada todo toda todos todas outro outra outros
pode podem poder tudo nada algo alguém alguma algum vez vezes mesmo mesma bem aqui lá também
`.split(/\s+/).filter(Boolean));

const SENT_END = /[.!?…]["”’')\]]*$/;

/**
 * Instantes (s) em que a fala termina uma frase: segmento que acaba em pontuação
 * ou uma pausa de pelo menos 0,5 s antes do próximo segmento.
 */
export function sentenceEnds(segments, { gap = 0.5 } = {}) {
  const out = [];
  segments.forEach((s, i) => {
    const text = cleanSpeech(s.text);
    const next = segments[i + 1];
    if (SENT_END.test(text) || (next && next.start - s.end >= gap)) out.push(s.end);
  });
  return out;
}

/** Segmentos que se sobrepõem ao intervalo [start, end). */
export function segmentsInRange(segments, start, end) {
  return segments.filter((s) => s.end > start && s.start < end);
}

// Marcações que o Whisper escreve no lugar de fala: [Música], (risos), ♪ ♫.
const TAGS = /\[[^\]]*\]|\([^)]*\)|[♪♫♬]+/g;

/** Tira as marcações e espaços sobrando. Devolve '' se não sobrou fala. */
export function cleanSpeech(text) {
  return (text || '').replace(TAGS, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Converte segmentos medidos no áudio bom para a linha do tempo do vídeo.
 * good(t) = offsetSec + rate * video(t)  =>  video(t) = (good - offsetSec) / rate.
 * windowStart: instante do áudio bom em que a transcrição começou (ver transcribe-core).
 */
export function toVideoTimeline(segments, { offsetSec = 0, rate = 1, windowStart = 0, duration = Infinity } = {}) {
  const out = [];
  for (const s of segments) {
    const text = cleanSpeech(s.text);
    if (!text) continue; // só marcação (música, ruído): não é fala
    const a = (windowStart + s.start - offsetSec) / rate;
    const b = (windowStart + s.end - offsetSec) / rate;
    if (b <= 0 || a >= duration) continue;
    out.push({ start: Math.max(0, a), end: Math.min(duration, b), text });
  }
  return out;
}

function capitalize(w) {
  return w.charAt(0).toLocaleUpperCase('pt-BR') + w.slice(1);
}

/** Primeiras frases do texto, até `max` caracteres. */
export function firstSentences(text, max = 160) {
  const t = text.replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const parts = t.split(/(?<=[.!?…])\s+/);
  let out = '';
  for (const p of parts) {
    if ((out + ' ' + p).trim().length > max) break;
    out = (out + ' ' + p).trim();
  }
  if (!out) {
    out = t.slice(0, max);
    out = out.slice(0, out.lastIndexOf(' ') > 40 ? out.lastIndexOf(' ') : max).trim() + '…';
  }
  return out;
}

/**
 * Título e trecho de um take, a partir dos segmentos dele.
 * title: as 3 palavras mais frequentes (sem stopwords). excerpt: o começo da fala.
 */
export function describeTake(segments) {
  const text = segments.map((s) => cleanSpeech(s.text)).filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  if (!text) return { title: 'Sem fala', excerpt: '', speech: false };
  const freq = new Map();
  for (const w of text.toLowerCase().match(/\p{L}[\p{L}’'-]*/gu) || []) {
    if (w.length < 4 || STOP.has(w)) continue;
    freq.set(w, (freq.get(w) || 0) + 1);
  }
  const top = [...freq].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'pt-BR')).slice(0, 3).map(([w]) => capitalize(w));
  const title = top.length ? top.join(' · ') : firstSentences(text, 40).replace(/[.!?…]+$/, '');
  return { title, excerpt: firstSentences(text, 160), speech: true };
}

/** Nome de arquivo seguro a partir de um título: sem acento, minúsculo, hífens. */
export function slugify(s, max = 40) {
  return (s || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/g, '');
}
