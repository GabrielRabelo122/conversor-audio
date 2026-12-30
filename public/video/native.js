// Porta de entrada do motor rápido (native-worker.js). Se um trabalho não puder ser feito com os codecs do
// computador, rejeita com Unsupported e quem chamou usa o FFmpeg.
export class Unsupported extends Error {}

const has = () => typeof AudioDecoder === 'function' && typeof VideoEncoder === 'function' && typeof OffscreenCanvas === 'function' && !new URLSearchParams(location.search).has('compat');

export class Native {
  #live = new Map(); // worker -> reject

  #run(data, { onProgress, transfer = [] } = {}) {
    if (!has()) return Promise.reject(new Unsupported('sem WebCodecs'));
    return new Promise((resolve, reject) => {
      const w = new Worker(new URL('./native-worker.js', import.meta.url), { type: 'module' });
      const end = (fn, v) => { this.#live.delete(w); w.terminate(); fn(v); };
      this.#live.set(w, () => end(reject, new Error('Cancelado.')));
      w.onmessage = ({ data: d }) => {
        if (d.type === 'progress') onProgress?.(d.f);
        else if (d.type === 'done') end(resolve, d.result);
        else end(reject, new Unsupported(d.message));
      };
      w.onerror = (e) => end(reject, new Unsupported(e.message || 'worker'));
      w.postMessage(data, transfer);
    });
  }

  /** Som de [start, start+len) em Int16. Trechos longos são divididos entre alguns núcleos. */
  async pcm(file, { start = 0, len, sr = 8000, channels = 1, onProgress } = {}) {
    const cores = navigator.hardwareConcurrency || 2;
    const n = len > 240 ? Math.max(1, Math.min(4, cores - 1)) : 1;
    const total = Math.round(len * sr);
    const edges = Array.from({ length: n + 1 }, (_, i) => Math.floor((total * i) / n));
    const pct = new Array(n).fill(0);
    const parts = await Promise.all(edges.slice(1).map((to, i) => this.#run({ job: 'pcm', file, start: start + edges[i] / sr, end: start + to / sr, sr, channels }, {
      onProgress: (f) => { pct[i] = f; onProgress?.(pct.reduce((a, b) => a + b, 0) / n); },
    })));
    if (n === 1) return parts[0];
    const all = new Int16Array(total * channels);
    parts.forEach((p, i) => all.set(p, edges[i] * channels));
    return all;
  }

  cut(o, on) { return this.#run({ job: 'cut', ...o }, on); }
  whole(o, on) { return this.#run({ job: 'whole', name: fresh(), ...o }, on); }
  convert(o, on) { return this.#run({ job: 'convert', name: fresh(), ...o }, on); }

  cancel() { for (const stop of [...this.#live.values()]) stop(); }
}

const fresh = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`;

/** Apaga vídeos prontos de visitas antigas (mais de um dia) que não estão em `keep` (os últimos arquivos). */
export async function sweepOutputs(keep) {
  try {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('saidas');
    for await (const name of dir.keys()) if (!keep.has(name) && Date.now() - parseInt(name, 10) > 864e5) await dir.removeEntry(name).catch(() => {});
  } catch { /* nada guardado, ou navegador sem esse recurso */ }
}
