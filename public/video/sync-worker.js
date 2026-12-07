// Roda a análise de sincronia fora da tela principal, para a página não travar.
import { alignAudio } from './sync-core.js';

self.onmessage = (ev) => {
  const { src, ref, windowSec } = ev.data;
  try {
    const r = alignAudio(src, ref, {
      windowSec,
      onProgress: (f, text) => self.postMessage({ type: 'progress', f, text }),
    });
    delete r.features; // grande e só útil para depuração
    self.postMessage({ type: 'done', result: r });
  } catch (err) {
    self.postMessage({ type: 'error', message: String(err?.message || err) });
  }
};
