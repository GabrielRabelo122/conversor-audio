// Planejador de cortes: divide um vídeo longo em takes de 40 s a 1 min 30 s.
// Prefere cortar: (1) no fim de uma frase da fala, (2) numa pausa, (3) num quadro-chave
// (corte sem recodificar). Cada take decide sozinho se precisa recodificar: só copia
// quando começa num quadro-chave.
export const MIN_TAKE = 40;
export const MAX_TAKE = 90;
export const TARGET_TAKE = 65;

/** Acha pausas (silêncios) em PCM mono Int16. Limiar adaptativo pelo ruído de fundo. */
export function detectPauses(pcm, sr, { minPause = 0.3 } = {}) {
  const hop = Math.round(sr * 0.02);
  const n = Math.floor(pcm.length / hop);
  if (n < 10) return [];
  const rms = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let j = i * hop; j < (i + 1) * hop; j++) s += pcm[j] * pcm[j];
    rms[i] = Math.sqrt(s / hop);
  }
  const sorted = Array.from(rms).sort((a, b) => a - b);
  const floor = sorted[Math.floor(n * 0.1)];
  const loud = sorted[Math.floor(n * 0.9)];
  const thr = Math.max(floor * 2.5, loud * 0.06, 1);
  const out = [];
  let start = -1;
  for (let i = 0; i <= n; i++) {
    const quiet = i < n && rms[i] < thr;
    if (quiet && start < 0) start = i;
    if (!quiet && start >= 0) {
      const a = (start * hop) / sr;
      const b = (i * hop) / sr;
      if (b - a >= minPause) out.push({ start: a, end: b });
      start = -1;
    }
  }
  return out;
}

/** Quanto t está depois do fim de frase mais recente (s), ou Infinity se nenhum vem antes de t. */
function sinceSentenceEnd(sorted, t) {
  let lo = 0; let hi = sorted.length; // primeiro índice com valor > t
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] <= t) lo = mid + 1; else hi = mid;
  }
  return lo > 0 ? t - sorted[lo - 1] : Infinity;
}

/** Distância do valor t ao elemento mais próximo de um array ordenado. */
function nearestDist(sorted, t) {
  if (!sorted.length) return Infinity;
  let lo = 0; let hi = sorted.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < t) lo = mid + 1; else hi = mid;
  }
  let d = Math.abs(sorted[lo] - t);
  if (lo > 0) d = Math.min(d, Math.abs(sorted[lo - 1] - t));
  return d;
}

function pauseScore(t, pauses) {
  // quanto o ponto t está dentro de uma pausa (0 a 1+), pausas longas valem mais
  let best = 0;
  for (const p of pauses) {
    if (t >= p.start - 0.05 && t <= p.end + 0.05) {
      best = Math.max(best, Math.min(1.5, (p.end - p.start) / 0.8));
    }
  }
  return best;
}

/**
 * Planeja os takes. Devolve { takes:[{start,end,reencode}], mode }.
 * keyframes: tempos (s) dos quadros-chave.
 * sentenceEnds: tempos (s) onde a fala termina uma frase (vem da transcrição).
 * mode: 'quadros-chave' (todos copiam), 'misto' (alguns recodificam), 'exato' (grade de 0,25 s).
 */
/** Score do gancho mais próximo de t (até 0,5 s), com peso pela distância. hooks: [{t, score}]. */
function bestHookNear(hooks, t) {
  if (!hooks.length) return 0;
  let lo = 0; let hi = hooks.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (hooks[mid].t < t - 0.5) lo = mid + 1; else hi = mid; }
  let best = 0;
  for (let i = lo; i < hooks.length && hooks[i].t <= t + 0.5; i++) {
    // o bônus diminui com a distância: cortar exatamente no gancho vale mais
    const w = 1 - Math.abs(hooks[i].t - t) / 0.5;
    best = Math.max(best, hooks[i].score * w);
  }
  return best;
}

export function planTakes(duration, { pauses = [], keyframes = [], sentenceEnds = [], hooks = [], min = MIN_TAKE, max = MAX_TAKE, target = TARGET_TAKE } = {}) {
  const hk = [...hooks].sort((a, b) => a.t - b.t);
  if (!(duration > 0)) return { takes: [], mode: 'nenhum' };
  if (duration <= max) return { takes: [{ start: 0, end: duration, reencode: false }], mode: 'unico' };

  const kfs = [...keyframes].sort((a, b) => a - b);
  const ends = [...sentenceEnds].sort((a, b) => a - b);
  // o início do vídeo é sempre um quadro-chave
  const isKf = (t) => t <= 0.002 || nearestDist(kfs, t) <= 0.002;

  // Pequena folga depois do ponto final: o corte cai no silêncio, não colado na última sílaba.
  const SENTENCE_GAP = 0.1;

  const attempt = (cands, exact) => {
    const pts = [...new Set([0, ...cands.filter((t) => t > 0 && t < duration).map((t) => +t.toFixed(3)), duration])].sort((a, b) => a - b);
    const n = pts.length;
    const boundaryCost = (t) => {
      if (exact) return 6 - 6 * Math.min(1, pauseScore(t, pauses));
      let c = 6 - 6 * Math.min(1, pauseScore(t, pauses));
      // fim de frase vale muito: o corte precisa vir depois da última palavra, não antes
      const since = sinceSentenceEnd(ends, t);
      if (since >= 0 && since <= 0.6) c -= 3;
      // começar o próximo take num gancho prende mais a atenção
      c -= 2 * bestHookNear(hk, t);
      if (!isKf(t)) c += 1.5; // corte fora de quadro-chave exige recodificar
      return Math.max(0, c);
    };
    const cost = new Float64Array(n).fill(Infinity);
    const prev = new Int32Array(n).fill(-1);
    cost[0] = 0;
    const bc = new Float64Array(n);
    for (let j = 1; j < n - 1; j++) bc[j] = boundaryCost(pts[j]);
    for (let j = 1; j < n; j++) {
      const b = j === n - 1 ? 0 : bc[j];
      for (let i = j - 1; i >= 0; i--) {
        const len = pts[j] - pts[i];
        if (len > max) break;
        if (len < min || !isFinite(cost[i])) continue;
        const c = cost[i] + ((len - target) / 25) ** 2 + b;
        if (c < cost[j]) { cost[j] = c; prev[j] = i; }
      }
    }
    if (!isFinite(cost[n - 1])) return null;
    const idx = [];
    for (let k = n - 1; k >= 0; k = prev[k]) { idx.push(k); if (k === 0) break; }
    idx.reverse();
    const takes = [];
    for (let k = 0; k + 1 < idx.length; k++) {
      const start = pts[idx[k]];
      takes.push({ start, end: pts[idx[k + 1]], reencode: exact ? true : !isKf(start) });
    }
    return takes;
  };

  const modeOf = (takes) => {
    const re = takes.filter((t) => t.reencode).length;
    return re === 0 ? 'quadros-chave' : 'misto';
  };

  const primary = attempt([...kfs, ...ends.map((e) => e + SENTENCE_GAP)], false);
  if (primary) return { takes: primary, mode: modeOf(primary) };

  const grid = [];
  for (let t = 0.25; t < duration; t += 0.25) grid.push(+t.toFixed(2));
  const g = attempt([...kfs, ...ends.map((e) => e + SENTENCE_GAP), ...grid], true);
  if (g) return { takes: g, mode: 'exato' };
  return { takes: [{ start: 0, end: duration, reencode: false }], mode: 'unico' };
}

/**
 * Escolhe n trechos soltos do vídeo para postar. Prefere fala contínua (nem música, nem silêncio),
 * com começo e fim numa pausa, e espalha os cortes pelo vídeo. avoid: trechos que não podem repetir.
 */
export function pickCuts(duration, { n = 5, min = 30, max = 60, pauses = [], pcm = null, sr = 8000, avoid = [] } = {}) {
  if (!(duration > 0)) return [];
  if (duration <= max && !avoid.length && n === 1) return [{ start: 0, end: duration }];
  if (duration < min) return avoid.length ? [] : [{ start: 0, end: duration }];
  // Volume médio por segundo, para dar preferência aos momentos de mais energia.
  const loud = [0];
  if (pcm) {
    for (let s = 0; (s + 1) * sr <= pcm.length; s++) {
      let e = 0;
      for (let i = s * sr; i < (s + 1) * sr; i += 4) e += pcm[i] * pcm[i];
      loud.push(loud[s] + Math.sqrt((e * 4) / sr));
    }
  }
  const mean = loud.length > 1 ? loud.at(-1) / (loud.length - 1) || 1 : 1;
  const energy = (a, b) => {
    if (loud.length < 3) return 1;
    const i = Math.min(loud.length - 2, Math.floor(a)); const j = Math.min(loud.length - 1, Math.max(i + 1, Math.round(b)));
    return (loud[j] - loud[i]) / (j - i) / mean;
  };
  const ps = [...pauses].sort((a, b) => a.start - b.start);
  const cands = [];
  const add = (start, end, before, after, inner) => {
    const len = end - start;
    const quiet = inner.reduce((s, p) => s + p.end - p.start, 0) / len;
    const longest = inner.reduce((m, p) => Math.max(m, p.end - p.start), 0);
    const perMin = (inner.length / len) * 60;
    let score = Math.min(1, before / 0.8) + Math.min(1, after / 0.8);
    score += perMin < 4 ? -2 : perMin > 60 ? -1 : 1; // música quase não tem pausa; fala tem
    score -= Math.max(0, quiet - 0.3) * 4 + Math.max(0, longest - 2);
    score += Math.max(-1, Math.min(1, (energy(start, end) - 1) * 1.5));
    cands.push({ start: +start.toFixed(3), end: +end.toFixed(3), score });
  };
  const starts = [{ t: 0, len: 0.4, i: -1 }, ...ps.map((p, i) => ({ t: Math.max(p.start, p.end - 0.15), len: p.end - p.start, i }))];
  for (const s of starts) {
    for (let j = s.i + 1; j < ps.length; j++) {
      const end = Math.min(ps[j].end, ps[j].start + 0.3);
      if (end - s.t > max) break;
      if (end - s.t >= min) add(s.t, end, s.len, ps[j].end - ps[j].start, ps.slice(s.i + 1, j));
    }
    if (duration - s.t >= min && duration - s.t <= max) add(s.t, duration, s.len, 0.4, ps.slice(s.i + 1));
  }
  // Reserva: vídeo sem pausas claras. A grade só entra onde não houver coisa melhor.
  const mid = Math.min(max, (min + max) / 2);
  for (let t = 0; t + min <= duration; t += Math.max(1, mid / 4)) cands.push({ start: +t.toFixed(3), end: +Math.min(duration, t + mid).toFixed(3), score: -6 });
  cands.sort((a, b) => b.score - a.score);

  const out = [];
  const free = (c) => [...out, ...avoid].every((o) => c.end <= o.start + 0.5 || c.start >= o.end - 0.5);
  const zone = duration / n;
  for (let z = 0; z < n; z++) {
    const c = cands.find((x) => { const m = (x.start + x.end) / 2; return m >= z * zone && m < (z + 1) * zone && free(x); });
    if (c && c.score > -4) out.push(c);
  }
  for (const c of cands) { if (out.length >= n) break; if (free(c)) out.push(c); }
  return out.sort((a, b) => a.start - b.start).map(({ start, end }) => ({ start, end }));
}

/**
 * Leva o fim do corte para o fim de uma frase, sem passar de max nem de limit.
 * words: palavras com tempos do vídeo, transcritas até um pouco depois do fim planejado.
 */
export function endOnSentence(cut, words, { min, max, limit = Infinity }) {
  let best = null;
  words.forEach((w, i) => {
    if (!/[.!?…]["”’)]*$/.test(w.text)) return;
    const end = Math.min(w.end + 0.35, words[i + 1]?.start ?? Infinity, limit);
    const len = end - cut.start;
    if (end < w.end - 0.05 || len < min * 0.8 || len > max + 3) return;
    if (!best || Math.abs(end - cut.end) < Math.abs(best - cut.end)) best = end;
  });
  return best == null ? cut : { ...cut, end: +best.toFixed(3) };
}
