// Desenho da forma de onda, no estilo dos clipes de áudio de um editor.

const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
let colors = null;

/**
 * peaks: 0..100. filled: fração colorida. head: posição da agulha (0..1) ou null.
 * Redesenha só o que cabe na tela: uma barra a cada 3 px.
 */
export function drawWave(canvas, { peaks, filled = 0, head = null, gap = 1, color = '--audio' }) {
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (!w || !h) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const g = canvas.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  colors ||= Object.fromEntries(['--audio', '--video', '--wave-idle', '--needle'].map((n) => [n, css(n)]));
  if (peaks?.length) {
    const step = 2 + gap;
    const n = Math.floor(w / step);
    for (let i = 0; i < n; i++) {
      const from = Math.floor((i * peaks.length) / n);
      const to = Math.max(from + 1, Math.floor(((i + 1) * peaks.length) / n));
      let p = 0;
      for (let k = from; k < to; k++) if (peaks[k] > p) p = peaks[k];
      const bar = Math.max(2, (p / 100) * (h - 12));
      g.fillStyle = (i + 1) / n <= filled ? colors[color] : colors['--wave-idle'];
      g.fillRect(i * step, (h - bar) / 2, 2, bar);
    }
  }
  if (head != null) {
    const x = Math.min(w - 2, Math.max(0, head * w - 1));
    g.fillStyle = colors['--needle'];
    g.fillRect(x, 0, 2, h);
    g.beginPath();
    g.moveTo(x - 4, 0); g.lineTo(x + 6, 0); g.lineTo(x + 1, 7);
    g.fill();
  }
}

/** Onda decorativa da tela inicial: sempre a mesma, com cara de fala (frases e pausas). */
export function artPeaks(n) {
  return Array.from({ length: n }, (_, i) => {
    const phrase = Math.max(0, Math.sin(i * 0.085 + Math.sin(i * 0.021) * 2)) ** 0.6;
    const syllable = 0.45 + 0.55 * Math.abs(Math.sin(i * 0.9) * Math.sin(i * 0.37 + 1));
    return 1 + 99 * phrase * syllable;
  });
}

/** Picos (0..100) de um PCM já em memória. */
export function pcmPeaks(pcm, bins = 1600) {
  const n = Math.min(bins, pcm.length);
  const out = new Array(n);
  let top = 1e-9;
  for (let i = 0; i < n; i++) {
    let m = 0;
    const to = Math.floor(((i + 1) * pcm.length) / n);
    for (let k = Math.floor((i * pcm.length) / n); k < to; k++) { const v = Math.abs(pcm[k]); if (v > m) m = v; }
    out[i] = m;
    if (m > top) top = m;
  }
  return out.map((v) => (100 * v) / top);
}
