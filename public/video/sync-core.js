// Sincronização de áudio: acha em que ponto de uma gravação longa (áudio bom) o áudio de um vídeo se encaixa
// e mede o alinhamento fino (e a deriva de relógio) para trocar o áudio sem perder a sincronia.
// Módulo puro (sem DOM): roda no Worker e nos testes do Node.
//
// Entrada: dois sinais PCM mono Int16 a 8 kHz.
//   src = áudio bom (pode ter horas)   ref = áudio do próprio vídeo (a "guia")
// Saída: srcTime(t) = offsetSec + rate * t   (posição no áudio bom que corresponde ao instante t do vídeo)
//
// Etapa 1 (grossa): correlação normalizada (NCC) de características de energia em 4 bandas, 100 quadros/s,
//   via FFT. Custa quase nada mesmo para 3 h de áudio e acha o trecho certo.
// Etapa 2 (fina): GCC-PHAT em janelas de 8 s espalhadas pelo vídeo. Dá o alinhamento em frações de ms e,
//   com várias janelas, a deriva (relógios de câmera e gravador nunca batem exatamente).

export const SR = 8000;
const FRAME = 256;
const HOP = 80;                       // 10 ms
export const FRAMES_PER_SEC = SR / HOP; // 100
const BAND_EDGES_HZ = [150, 400, 900, 1800, 3600];

// ---------------------------------------------------------------- FFT

const twCache = new Map();
function twiddles(n) {
  let t = twCache.get(n);
  if (!t) {
    const cos = new Float64Array(n >> 1);
    const sin = new Float64Array(n >> 1);
    for (let k = 0; k < n >> 1; k++) {
      const a = (2 * Math.PI * k) / n;
      cos[k] = Math.cos(a);
      sin[k] = Math.sin(a);
    }
    t = { cos, sin };
    if (twCache.size > 6) twCache.clear();
    twCache.set(n, t);
  }
  return t;
}

/** FFT radix-2 in-place. n precisa ser potência de 2. */
export function fft(re, im, inverse = false) {
  const n = re.length;
  if (n & (n - 1)) throw new Error('FFT exige tamanho em potência de 2.');
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  const { cos, sin } = twiddles(n);
  const sgn = inverse ? 1 : -1;
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const step = n / len;
    for (let i = 0; i < n; i += len) {
      for (let j = 0, k = 0; j < half; j++, k += step) {
        const wr = cos[k];
        const wi = sgn * sin[k];
        const a = i + j;
        const b = a + half;
        const xr = re[b] * wr - im[b] * wi;
        const xi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - xr; im[b] = im[a] - xi;
        re[a] += xr; im[a] += xi;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
  }
}

export function nextPow2(n) {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

// ---------------------------------------------------------------- características

/**
 * Energia em dB por quadro de 10 ms, em 4 bandas de voz (150 Hz a 3,6 kHz) e no total.
 * Devolve { frames, bands: Float32Array[4], total: Float32Array }.
 */
export function bandFeatures(pcm, { onProgress } = {}) {
  const nb = BAND_EDGES_HZ.length - 1;
  const bins = BAND_EDGES_HZ.map((f) => Math.round((f * FRAME) / SR));
  const frames = pcm.length >= FRAME ? Math.floor((pcm.length - FRAME) / HOP) + 1 : 0;
  const bands = Array.from({ length: nb }, () => new Float32Array(frames));
  const total = new Float32Array(frames);
  const win = new Float64Array(FRAME);
  for (let i = 0; i < FRAME; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FRAME - 1));
  const re = new Float64Array(FRAME);
  const im = new Float64Array(FRAME);
  const EPS = 1e-3;
  const tenLog = 10 / Math.LN10;

  for (let t = 0; t < frames; t += 2) {
    const o1 = t * HOP;
    const two = t + 1 < frames;
    const o2 = (t + 1) * HOP;
    for (let i = 0; i < FRAME; i++) {
      re[i] = pcm[o1 + i] * win[i];
      im[i] = two ? pcm[o2 + i] * win[i] : 0;
    }
    fft(re, im);
    for (let b = 0; b < nb; b++) {
      let pa = 0;
      let pb = 0;
      for (let k = bins[b]; k < bins[b + 1]; k++) {
        const nk = (FRAME - k) & (FRAME - 1);
        const ar = (re[k] + re[nk]) / 2;
        const ai = (im[k] - im[nk]) / 2;
        const br = (im[k] + im[nk]) / 2;
        const bi = -(re[k] - re[nk]) / 2;
        pa += ar * ar + ai * ai;
        pb += br * br + bi * bi;
      }
      bands[b][t] = tenLog * Math.log(pa + EPS);
      if (two) bands[b][t + 1] = tenLog * Math.log(pb + EPS);
    }
    if (onProgress && (t & 0x3fff) === 0) onProgress(t / frames);
  }
  for (let t = 0; t < frames; t++) {
    let s = 0;
    for (let b = 0; b < nb; b++) s += Math.pow(10, bands[b][t] / 10);
    total[t] = tenLog * Math.log(s + EPS);
  }
  return { frames, bands, total };
}

function percentile(arr, p) {
  const step = Math.max(1, Math.floor(arr.length / 20000));
  const s = [];
  for (let i = 0; i < arr.length; i += step) s.push(arr[i]);
  s.sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.max(0, Math.floor((p / 100) * (s.length - 1))))] : 0;
}

/** Limita o "chão" de cada banda (silêncio digital não pode dominar a comparação). */
export function normalizeFeatures(feat, rangeDb = 45) {
  const bands = feat.bands.map((b) => {
    const hi = percentile(b, 95);
    const lo = hi - rangeDb;
    const out = new Float32Array(b.length);
    for (let i = 0; i < b.length; i++) out[i] = b[i] < lo ? lo : b[i];
    return out;
  });
  return { frames: feat.frames, bands, total: feat.total };
}

// ---------------------------------------------------------------- etapa 1: NCC

function prefix(arr) {
  const p = new Float64Array(arr.length + 1);
  for (let i = 0; i < arr.length; i++) p[i + 1] = p[i] + arr[i];
  return p;
}

/**
 * Procura S (curto) dentro de L (longo). Aceita sobreposição parcial (pelo menos minOverlap quadros).
 * Devolve { lag, score, second, overlap } com lag = quadro de L onde S[0] cai (pode ser negativo).
 */
export function coarseMatch(L, S, { minOverlapSec = 20, exclusionSec = 5, onProgress } = {}) {
  const TL = L.frames;
  const TS = S.frames;
  if (TS < 100 || TL < 100) throw new Error('Áudio curto demais para sincronizar.');
  const minOv = Math.min(TS, Math.max(100, Math.round(minOverlapSec * FRAMES_PER_SEC)), TL);
  const pad = TS - minOv;
  const lagMin = -pad;
  const lagMax = TL - minOv;
  const N = nextPow2(TL + TS + 2);
  const nb = L.bands.length;

  const cRe = new Float64Array(N);
  const cIm = new Float64Array(N);
  const aRe = new Float64Array(N);
  const aIm = new Float64Array(N);
  const bRe = new Float64Array(N);
  const bIm = new Float64Array(N);
  const PL = [];
  const PLL = [];
  const PS = [];
  const PSS = [];
  for (let b = 0; b < nb; b++) {
    aRe.fill(0); aIm.fill(0); bRe.fill(0); bIm.fill(0);
    aRe.set(L.bands[b]);
    bRe.set(S.bands[b]);
    fft(aRe, aIm);
    fft(bRe, bIm);
    for (let k = 0; k < N; k++) {
      // A * conj(B)
      cRe[k] += aRe[k] * bRe[k] + aIm[k] * bIm[k];
      cIm[k] += aIm[k] * bRe[k] - aRe[k] * bIm[k];
    }
    PL.push(prefix(L.bands[b]));
    PS.push(prefix(S.bands[b]));
    const l2 = new Float64Array(TL);
    for (let i = 0; i < TL; i++) l2[i] = L.bands[b][i] * L.bands[b][i];
    const s2 = new Float64Array(TS);
    for (let i = 0; i < TS; i++) s2[i] = S.bands[b][i] * S.bands[b][i];
    PLL.push(prefix(l2));
    PSS.push(prefix(s2));
    if (onProgress) onProgress((b + 1) / (nb + 1));
  }
  fft(cRe, cIm, true);

  const count = lagMax - lagMin + 1;
  const ncc = new Float32Array(count);
  for (let lag = lagMin; lag <= lagMax; lag++) {
    const lo = Math.max(0, -lag);
    const hi = Math.min(TS, TL - lag);
    const n = hi - lo;
    if (n < minOv) { ncc[lag - lagMin] = -1; continue; }
    const c = cRe[lag >= 0 ? lag : N + lag];
    let sumCross = 0; let denL = 0; let denS = 0;
    // c já soma todas as bandas; as médias e variâncias são por banda
    let meanTerm = 0;
    for (let b = 0; b < nb; b++) {
      const sL = PL[b][lag + hi] - PL[b][lag + lo];
      const sS = PS[b][hi] - PS[b][lo];
      const sLL = PLL[b][lag + hi] - PLL[b][lag + lo];
      const sSS = PSS[b][hi] - PSS[b][lo];
      meanTerm += (sL * sS) / n;
      denL += sLL - (sL * sL) / n;
      denS += sSS - (sS * sS) / n;
    }
    sumCross = c - meanTerm;
    const den = Math.sqrt(Math.max(denL, 1e-9) * Math.max(denS, 1e-9));
    ncc[lag - lagMin] = den > 0 ? sumCross / den : 0;
  }

  // ranking: NCC com leve penalidade para sobreposição parcial
  let best = -2; let bestI = 0;
  const weighted = (i) => {
    const lag = i + lagMin;
    const n = Math.min(TS, TL - lag) - Math.max(0, -lag);
    return ncc[i] * Math.sqrt(n / TS);
  };
  for (let i = 0; i < count; i++) {
    const w = weighted(i);
    if (w > best) { best = w; bestI = i; }
  }
  const excl = Math.round(exclusionSec * FRAMES_PER_SEC);
  let second = -1;
  for (let i = 0; i < count; i++) {
    if (Math.abs(i - bestI) <= excl) continue;
    const w = weighted(i);
    if (w > second) second = w;
  }
  const lag = bestI + lagMin;
  const overlap = Math.min(TS, TL - lag) - Math.max(0, -lag);
  return { lag, score: ncc[bestI], weighted: best, second, overlap, overlapFraction: overlap / TS };
}

// ---------------------------------------------------------------- etapa 2: GCC-PHAT

/**
 * Posição fina de `seg` (Float64Array) dentro de `win` (Float64Array), em amostras (pode ser fracionária).
 * Devolve { pos, psr } ou null. pos = índice em win onde seg[0] cai.
 */
export function phatLocate(win, seg, { lowHz = 100, highHz = 3500 } = {}) {
  const N = nextPow2(win.length + seg.length);
  const xr = new Float64Array(N);
  const xi = new Float64Array(N);
  const yr = new Float64Array(N);
  const yi = new Float64Array(N);
  xr.set(win);
  yr.set(seg);
  fft(xr, xi);
  fft(yr, yi);
  const kLo = Math.max(1, Math.floor((lowHz / SR) * N));
  const kHi = Math.min(N >> 1, Math.ceil((highHz / SR) * N));
  const rr = new Float64Array(N);
  const ri = new Float64Array(N);
  for (let k = kLo; k <= kHi; k++) {
    const cr = xr[k] * yr[k] + xi[k] * yi[k];
    const ci = xi[k] * yr[k] - xr[k] * yi[k];
    const m = Math.hypot(cr, ci) + 1e-9;
    rr[k] = cr / m; ri[k] = ci / m;
    rr[N - k] = rr[k]; ri[N - k] = -ri[k];
  }
  fft(rr, ri, true);
  const maxLag = win.length - seg.length;
  if (maxLag < 0) return null;
  // lags válidos: 0..maxLag (seg inteiro dentro de win)
  let best = -Infinity; let bi = 0;
  for (let l = 0; l <= maxLag; l++) {
    if (rr[l] > best) { best = rr[l]; bi = l; }
  }
  // PSR: pico contra média e desvio do resto
  let sum = 0; let sum2 = 0; let cnt = 0;
  for (let l = 0; l <= maxLag; l++) {
    if (Math.abs(l - bi) < 40) continue;
    sum += rr[l]; sum2 += rr[l] * rr[l]; cnt++;
  }
  const mean = cnt ? sum / cnt : 0;
  const sd = cnt ? Math.sqrt(Math.max(sum2 / cnt - mean * mean, 1e-18)) : 1;
  const psr = (best - mean) / sd;
  // interpolação parabólica
  let frac = 0;
  if (bi > 0 && bi < maxLag) {
    const a = rr[bi - 1]; const b = rr[bi]; const c = rr[bi + 1];
    const den = a - 2 * b + c;
    if (den !== 0) frac = Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den));
  }
  return { pos: bi + frac, psr };
}

function toFloat(pcm, start, len) {
  const out = new Float64Array(len);
  for (let i = 0; i < len; i++) {
    const j = start + i;
    out[i] = j >= 0 && j < pcm.length ? pcm[j] : 0;
  }
  return out;
}

// ---------------------------------------------------------------- regressão robusta

function median(a) {
  const s = Float64Array.from(a).sort();
  const n = s.length;
  return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : 0;
}

/** Theil–Sen: reta y = a + b x resistente a pontos fora da curva. */
export function theilSen(xs, ys) {
  const n = xs.length;
  if (n === 1) return { a: ys[0], b: 0 };
  const slopes = [];
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (xs[j] !== xs[i]) slopes.push((ys[j] - ys[i]) / (xs[j] - xs[i]));
    }
  }
  const b = median(slopes);
  const a = median(ys.map((y, i) => y - b * xs[i]));
  return { a, b };
}

// ---------------------------------------------------------------- orquestração

/**
 * Alinha `ref` (áudio do vídeo) dentro de `src` (áudio bom). Ambos Int16Array mono 8 kHz.
 * opts.onProgress(fração, texto)
 */
export function alignAudio(src, ref, { onProgress = () => {}, windowSec = 8 } = {}) {
  const refSec = ref.length / SR;
  const srcSec = src.length / SR;
  if (refSec < 15) throw new Error('O vídeo precisa ter pelo menos 15 segundos de áudio para sincronizar.');
  if (srcSec < 15) throw new Error('O áudio bom precisa ter pelo menos 15 segundos.');

  onProgress(0.02, 'Analisando o áudio do vídeo…');
  const fRef = normalizeFeatures(bandFeatures(ref));
  onProgress(0.15, 'Analisando o áudio bom…');
  const fSrc = normalizeFeatures(bandFeatures(src, { onProgress: (f) => onProgress(0.15 + 0.45 * f, 'Analisando o áudio bom…') }));
  onProgress(0.62, 'Procurando o trecho…');
  const coarse = coarseMatch(fSrc, fRef, { onProgress: (f) => onProgress(0.62 + 0.15 * f, 'Procurando o trecho…') });
  const oCoarse = coarse.lag / FRAMES_PER_SEC; // posição no áudio bom do instante 0 do vídeo

  // janelas da etapa fina: em volta de pontos espaçados, escolhendo onde a voz é mais forte
  const W = Math.min(windowSec, Math.floor(refSec));
  const K = Math.max(1, Math.min(9, Math.floor(refSec / W)));
  const spacing = K > 1 ? (refSec - W) / (K - 1) : 0;
  const floorDb = percentile(fRef.total, 10);
  const wFrames = Math.round(W * FRAMES_PER_SEC);
  const pre = prefix(Float64Array.from(fRef.total, (v) => Math.max(0, v - floorDb)));
  const anchors = [];
  for (let i = 0; i < K; i++) {
    const nominal = K > 1 ? i * spacing : 0;
    const reach = K > 1 ? 0.35 * spacing : 0;
    let bestT = nominal; let bestE = -1;
    for (let d = -reach; d <= reach; d += 1) {
      const t = Math.min(Math.max(0, nominal + d), refSec - W);
      const f0 = Math.round(t * FRAMES_PER_SEC);
      const f1 = Math.min(fRef.frames, f0 + wFrames);
      const e = pre[f1] - pre[f0];
      if (e > bestE) { bestE = e; bestT = t; }
    }
    if (!anchors.some((a) => Math.abs(a.t - bestT) < W / 2)) anchors.push({ t: bestT });
  }

  const segLen = Math.round(W * SR);
  const found = [];
  anchors.forEach((a, idx) => {
    onProgress(0.78 + 0.2 * (idx / anchors.length), 'Medindo o alinhamento fino…');
    const margin = 1.0 + 0.002 * a.t;
    const predSrcStart = oCoarse + a.t;
    const winStartSample = Math.round((predSrcStart - margin) * SR);
    const winLen = segLen + 2 * Math.round(margin * SR);
    // a janela do vídeo precisa estar inteira dentro do áudio bom (as bordas da busca podem passar um pouco)
    if (predSrcStart * SR < 0 || predSrcStart * SR + segLen > src.length) return;
    const seg = toFloat(ref, Math.round(a.t * SR), segLen);
    const win = toFloat(src, winStartSample, winLen);
    const r = phatLocate(win, seg);
    if (!r) return;
    const srcPos = (winStartSample + r.pos) / SR; // onde a janela começa no áudio bom
    found.push({ t: a.t, offset: srcPos - a.t, psr: r.psr });
  });

  const good = found.filter((f) => f.psr >= 7.5);
  const notes = [];
  let offsetSec = oCoarse; let rate = 1; let method = 'grosso';
  let residualMs = null; let driftMs = 0;
  if (good.length) {
    const xs = good.map((g) => g.t + W / 2);
    const ys = good.map((g) => g.offset);
    const span = Math.max(...xs) - Math.min(...xs);
    const med = median(ys);
    if (good.length >= 4 && span >= 0.3 * refSec) {
      const { a, b } = theilSen(xs, ys);
      const resid = ys.map((y, i) => Math.abs(y - (a + b * xs[i])));
      residualMs = median(resid) * 1000;
      const totalDrift = Math.abs(b) * refSec;
      if (totalDrift > 0.012 && Math.abs(b) < 0.005 && residualMs < Math.max(6, 0.5 * totalDrift * 1000)) {
        offsetSec = a; rate = 1 + b; driftMs = b * refSec * 1000; method = 'deriva';
      } else {
        offsetSec = med; method = 'constante';
        if (totalDrift > 0.012) notes.push('Os pontos medidos não formam uma reta: o áudio pode ter cortes ou velocidades diferentes. Confira o resultado.');
      }
    } else {
      offsetSec = med; method = 'constante';
    }
  }

  // cobertura: instantes do vídeo (em segundos) que têm áudio bom
  const srcAt = (t) => offsetSec + rate * t;
  let covStart = 0; let covEnd = refSec;
  if (srcAt(0) < 0) covStart = (0 - offsetSec) / rate;
  if (srcAt(refSec) > srcSec) covEnd = (srcSec - offsetSec) / rate;
  covStart = Math.max(0, covStart); covEnd = Math.min(refSec, covEnd);
  const coverage = Math.max(0, (covEnd - covStart) / refSec);
  if (coverage < 0.999) notes.push(`O áudio bom cobre ${(coverage * 100).toFixed(0)}% do vídeo.`);

  // confiança: o alinhamento fino em várias janelas independentes é a prova mais forte;
  // o pico da etapa grossa precisa se destacar do resto.
  const ratio = coarse.second > 0 ? coarse.second / Math.max(coarse.weighted, 1e-6) : 0;
  const needed = found.length >= 5 ? 3 : Math.max(1, Math.ceil(found.length * 0.6));
  const fineOk = found.length > 0 && good.length >= needed;
  let confidence = 'baixa';
  if (fineOk && ratio <= 0.6) confidence = 'alta';
  else if (fineOk && (ratio <= 0.85 || coarse.score >= 0.3)) confidence = 'media';
  if (!fineOk) notes.push('Não consegui confirmar o alinhamento fino em trechos suficientes.');
  onProgress(1, 'Pronto');

  return {
    offsetSec, rate, method, confidence,
    coarse: { lag: coarse.lag, offsetSec: oCoarse, score: coarse.score, second: coarse.second, overlapFraction: coarse.overlapFraction },
    anchors: found.map((f) => ({ t: f.t, offset: f.offset, psr: f.psr })),
    usedAnchors: good.length,
    residualMs, driftMs, coverage, coverStart: covStart, coverEnd: covEnd, notes,
    features: { ref: fRef, src: fSrc },
  };
}
