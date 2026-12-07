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
