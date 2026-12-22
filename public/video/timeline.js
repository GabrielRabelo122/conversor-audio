// Linha do tempo: régua, vídeo (miniaturas), takes, som do vídeo e áudio bom, com agulha e zoom.
import { drawWave } from '/wave.js';
import { clock } from './monitor.js';

const STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
const THUMB_H = 54;

export function createTimeline(root, { onSeek, onTake }) {
  const $ = (s) => root.querySelector(s);
  const scroller = $('.tl-scroll');
  const inner = $('.tl-inner');
  const ruler = $('.tl-ruler');
  const film = $('.tl-film');
  const takesEl = $('.tl-takes');
  const wave = $('.tl-wave');
  const good = $('.tl-good');
  const needle = $('.tl-needle');
  const zoom = $('.tl-zoom');
  let dur = 0;
  let peaks = null;
  let time = 0;
  let job = 0; // muda a cada vídeo: interrompe as miniaturas do anterior

  const pct = (t) => `${(100 * t) / dur}%`;

  function drawRuler() {
    ruler.replaceChildren();
    if (!dur) return;
    const px = inner.clientWidth / dur;
    const step = STEPS.find((s) => s * px >= 72) || Math.ceil(72 / px / 3600) * 3600;
    for (let t = 0; t < dur; t += step) {
      if ((dur - t) * px < 40 && t) break; // sem rótulo cortado na ponta
      const tick = document.createElement('span');
      tick.style.left = pct(t);
      tick.textContent = clock(t);
      ruler.append(tick);
    }
  }
  function draw() {
    drawRuler();
    drawWave(wave, { peaks, filled: 1 });
  }
  function setTime(t, follow = false) {
    time = t;
    if (!dur) return;
    needle.style.left = pct(Math.min(t, dur));
    if (follow && inner.clientWidth > scroller.clientWidth) {
      const x = (t / dur) * inner.clientWidth;
      if (x < scroller.scrollLeft || x > scroller.scrollLeft + scroller.clientWidth - 24) scroller.scrollLeft = x - 40;
    }
  }

  const at = (e) => {
    const r = inner.getBoundingClientRect();
    return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * dur;
  };
  let dragging = false;
  inner.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !dur || e.target.closest('.tl-take')) return;
    dragging = true;
    inner.setPointerCapture(e.pointerId);
    onSeek(at(e));
  });
  inner.addEventListener('pointermove', (e) => { if (dragging) onSeek(at(e)); });
  ['pointerup', 'pointercancel'].forEach((n) => inner.addEventListener(n, () => { dragging = false; }));
  zoom.addEventListener('input', () => {
    // Mantém a agulha no lugar ao aproximar.
    const before = (time / (dur || 1)) * inner.clientWidth - scroller.scrollLeft;
    inner.style.width = `${Number(zoom.value) * 100}%`;
    scroller.scrollLeft = (time / (dur || 1)) * inner.clientWidth - before;
    draw();
  });
  new ResizeObserver(draw).observe(scroller);

  // Miniaturas tiradas do próprio arquivo, uma a uma, em um vídeo invisível.
  async function thumbs(url, mine) {
    const v = document.createElement('video');
    v.muted = true; v.preload = 'auto'; v.src = url;
    const once = (name) => new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('tempo')), 8000);
      v.addEventListener(name, () => { clearTimeout(t); resolve(); }, { once: true });
      v.addEventListener('error', () => { clearTimeout(t); reject(new Error('formato')); }, { once: true });
    });
    try {
      await once('loadeddata');
      const w = Math.max(24, Math.round((THUMB_H * v.videoWidth) / v.videoHeight)) || 96;
      const n = Math.max(4, Math.min(24, Math.ceil(scroller.clientWidth / w)));
      const cells = Array.from({ length: n }, () => { const c = document.createElement('canvas'); c.width = w * 2; c.height = THUMB_H * 2; return c; });
      film.replaceChildren(...cells);
      for (let i = 0; i < n; i++) {
        if (mine !== job) return;
        const wait = once('seeked');
        v.currentTime = ((i + 0.5) / n) * v.duration;
        await wait;
        if (mine !== job) return;
        cells[i].getContext('2d').drawImage(v, 0, 0, w * 2, THUMB_H * 2);
      }
    } catch { /* sem miniaturas: a faixa continua utilizável */ } finally {
      v.removeAttribute('src'); v.load();
    }
  }

  const api = {
    setTime,
    /** Novo vídeo. A duração chega depois, pelo navegador ou pela análise. */
    load(url) {
      job++;
      dur = 0; peaks = null;
      root.hidden = true;
      zoom.value = '1'; inner.style.width = '100%';
      film.replaceChildren(); api.setTakes([]); api.setGood(null); api.setPeaks(null);
      thumbs(url, job);
    },
    setDuration(d) {
      if (!(d > 0) || !Number.isFinite(d)) return;
      dur = d; root.hidden = false;
      draw(); setTime(time);
    },
    setPeaks(p) { peaks = p; wave.parentElement.classList.toggle('empty', !p); draw(); },
    setGood(g) {
      good.parentElement.hidden = !g;
      if (!g || !dur) return;
      const a = Math.max(0, g.start); const b = Math.min(dur, g.end);
      good.style.left = pct(a); good.style.width = pct(Math.max(0, b - a));
      good.textContent = g.name;
    },
    setTakes(takes) {
      takesEl.parentElement.hidden = !takes.length;
      takesEl.replaceChildren(...takes.map((t, i) => {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'tl-take';
        b.style.left = pct(t.start); b.style.width = pct(t.end - t.start);
        b.textContent = String(i + 1);
        b.title = `Take ${i + 1}: ${clock(t.start)} a ${clock(t.end)}${t.title ? `\n${t.title}` : ''}`;
        b.setAttribute('aria-label', `Ver take ${i + 1}`);
        b.addEventListener('click', () => onTake(i));
        return b;
      }));
    },
    setTakeState(i, state) { const b = takesEl.children[i]; if (b) b.dataset.state = state; },
  };
  return api;
}
