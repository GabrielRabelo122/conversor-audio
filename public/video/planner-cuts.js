// Planejador de cortes: divide um vídeo longo em takes de 40 s a 1 min 30 s,
// preferindo cortar em pausas da fala e em quadros-chave (corte sem recodificar).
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
 * keyframes: tempos (s) dos quadros-chave. Se nenhum plano cabe só com eles,
 * cai para uma grade de 0,25 s e marca reencode (corte exato, mais lento).
 */
export function planTakes(duration, { pauses = [], keyframes = [], min = MIN_TAKE, max = MAX_TAKE, target = TARGET_TAKE } = {}) {
  if (!(duration > 0)) return { takes: [], mode: 'nenhum' };
  if (duration <= max) return { takes: [{ start: 0, end: duration, reencode: false }], mode: 'unico' };

  const attempt = (cands, reencode) => {
    const pts = [0, ...cands.filter((t) => t > 0 && t < duration), duration];
    const n = pts.length;
    const cost = new Float64Array(n).fill(Infinity);
    const prev = new Int32Array(n).fill(-1);
    cost[0] = 0;
    for (let j = 1; j < n; j++) {
      const bc = j === n - 1 ? 0 : 6 - 6 * Math.min(1, pauseScore(pts[j], pauses));
      for (let i = j - 1; i >= 0; i--) {
        const len = pts[j] - pts[i];
        if (len > max) break;
        if (len < min || !isFinite(cost[i])) continue;
        const c = cost[i] + ((len - target) / 25) ** 2 + bc;
        if (c < cost[j]) { cost[j] = c; prev[j] = i; }
      }
    }
    if (!isFinite(cost[n - 1])) return null;
    const idx = [];
    for (let k = n - 1; k >= 0; k = prev[k]) { idx.push(k); if (k === 0) break; }
    idx.reverse();
    const takes = [];
    for (let k = 0; k + 1 < idx.length; k++) takes.push({ start: pts[idx[k]], end: pts[idx[k + 1]], reencode });
    return takes;
  };

  const kf = attempt(keyframes, false);
  if (kf) return { takes: kf, mode: 'quadros-chave' };
  const grid = [];
  for (let t = 0.25; t < duration; t += 0.25) grid.push(+t.toFixed(2));
  const g = attempt(grid, true);
  if (g) return { takes: g, mode: 'exato' };
  return { takes: [{ start: 0, end: duration, reencode: false }], mode: 'unico' };
}
