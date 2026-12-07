// Sinais sintéticos para testar a sincronização (voz fictícia: rajadas de ruído colorido com pausas).
export function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** "Fala" mono a 8 kHz, em Float64 (amplitude ~±1). */
export function fakeSpeech(seconds, seed = 1, sr = 8000) {
  const rnd = prng(seed);
  const n = Math.round(seconds * sr);
  const out = new Float64Array(n);
  let pos = 0;
  while (pos < n) {
    const sentence = 3 + Math.floor(rnd() * 6);
    for (let w = 0; w < sentence && pos < n; w++) {
      const len = Math.round((0.18 + rnd() * 0.45) * sr);
      const f1 = 250 + rnd() * 500; const f2 = 900 + rnd() * 1400; const f3 = 2000 + rnd() * 1200;
      const a1 = 0.5 + rnd(); const a2 = 0.3 + rnd() * 0.6; const a3 = 0.1 + rnd() * 0.3;
      const amp = 0.25 + rnd() * 0.5;
      for (let i = 0; i < len && pos + i < n; i++) {
        const t = i / sr;
        const env = Math.sin(Math.PI * i / len) ** 1.5;
        const v = a1 * Math.sin(2 * Math.PI * f1 * t) + a2 * Math.sin(2 * Math.PI * f2 * t) + a3 * Math.sin(2 * Math.PI * f3 * t)
          + 0.35 * (rnd() * 2 - 1);
        out[pos + i] = amp * env * v / 2;
      }
      pos += len + Math.round((0.04 + rnd() * 0.12) * sr);
    }
    pos += Math.round((0.6 + rnd() * 0.9) * sr); // pausa entre frases
  }
  return out;
}

export function toInt16(f) {
  const o = new Int16Array(f.length);
  for (let i = 0; i < f.length; i++) o[i] = Math.max(-32768, Math.min(32767, Math.round(f[i] * 20000)));
  return o;
}

/** Recorta [startSec, startSec+durSec) com deriva (rate = amostras de origem por amostra de saída) e degradação de "microfone de câmera". */
export function cameraTake(src, startSec, durSec, { rate = 1, noise = 0.05, gain = 0.4, seed = 9, sr = 8000 } = {}) {
  const rnd = prng(seed);
  const n = Math.round(durSec * sr);
  const out = new Float64Array(n);
  let lp = 0;
  for (let i = 0; i < n; i++) {
    const p = startSec * sr + i * rate;
    const i0 = Math.floor(p); const fr = p - i0;
    const a = i0 >= 0 && i0 < src.length ? src[i0] : 0;
    const b = i0 + 1 >= 0 && i0 + 1 < src.length ? src[i0 + 1] : 0;
    const v = a + (b - a) * fr;
    lp += 0.45 * (v - lp);                    // passa-baixa: sala/microfone ruim
    out[i] = gain * lp + noise * (rnd() * 2 - 1);
  }
  return out;
}
