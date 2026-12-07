// Cliente do worker de transcrição: carrega o modelo e manda partes de áudio para ele.
export function createTranscriber({ onProgress } = {}) {
  const w = new Worker(new URL('./transcribe-worker.js', import.meta.url), { type: 'module' });
  const pending = new Map();
  let seq = 0;
  let readyWaiter = null;
  let dead = null;

  const failAll = (err) => {
    dead = err;
    for (const { reject } of pending.values()) reject(err);
    pending.clear();
    readyWaiter?.reject(err);
    readyWaiter = null;
  };

  w.onmessage = (ev) => {
    const d = ev.data;
    if (d.type === 'progress') onProgress?.(d.f, d.file);
    else if (d.type === 'ready') { readyWaiter?.resolve(); readyWaiter = null; }
    else if (d.type === 'segments') { pending.get(d.id)?.resolve(d.segments); pending.delete(d.id); }
    else if (d.type === 'error') {
      if (d.id != null && pending.has(d.id)) { pending.get(d.id).reject(new Error(d.message)); pending.delete(d.id); }
      else failAll(new Error(d.message));
    }
  };
  w.onerror = (e) => failAll(new Error(e.message || 'Falha no motor de transcrição.'));

  return {
    /** Baixa (se preciso) e carrega o modelo. */
    load() {
      if (dead) return Promise.reject(dead);
      return new Promise((resolve, reject) => {
        readyWaiter = { resolve, reject };
        w.postMessage({ type: 'load' });
      });
    },
    /** Transcreve uma parte: Float32Array mono 16 kHz. Devolve segmentos relativos à parte. */
    run(audio) {
      if (dead) return Promise.reject(dead);
      const id = ++seq;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        w.postMessage({ type: 'run', id, audio }, [audio.buffer]);
      });
    },
    close() { w.terminate(); failAll(new Error('Transcrição encerrada.')); },
  };
}
