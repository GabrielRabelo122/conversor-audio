// Worker do Whisper (transformers.js + ONNX Runtime Web), tudo local no navegador.
// O modelo é baixado do Hugging Face na primeira vez e fica no cache do navegador.
import { pipeline, env } from '../vendor/transformers/transformers.bundle.js';

const MODEL = 'onnx-community/whisper-small_timestamped';
const post = (m, transfer) => self.postMessage(m, transfer || []);

const cores = navigator.hardwareConcurrency || 1;
env.allowLocalModels = false;
env.useBrowserCache = true;
env.backends.onnx.wasm.wasmPaths = new URL('../vendor/transformers/', import.meta.url).href;
// Com a página isolada dá para usar vários núcleos; sem isso, o ORT só roda em uma thread.
env.backends.onnx.wasm.numThreads = self.crossOriginIsolated ? (cores >= 12 ? 8 : cores >= 8 ? 6 : Math.min(4, cores)) : 1;

let asr = null;
let loading = null;

function load() {
  if (asr) return Promise.resolve(asr);
  if (!loading) {
    loading = pipeline('automatic-speech-recognition', MODEL, {
      dtype: 'q8',
      device: 'wasm',
      progress_callback: (p) => {
        if (p.status === 'progress' && typeof p.progress === 'number') {
          post({ type: 'progress', file: p.file, f: p.progress / 100 });
        }
      },
    }).then((m) => { asr = m; return m; });
  }
  return loading;
}

self.onmessage = async (ev) => {
  const d = ev.data;
  try {
    if (d.type === 'load') {
      await load();
      post({ type: 'ready' });
    } else if (d.type === 'run') {
      const m = await load();
      const out = await m(d.audio, {
        language: 'portuguese',
        task: 'transcribe',
        return_timestamps: 'word',
        chunk_length_s: 30,
        stride_length_s: 5,
      });
      const segments = (out.chunks || [])
        .map((c) => {
          const start = Number(c.timestamp?.[0]) || 0;
          const end = Number(c.timestamp?.[1]) || start;
          return { start, end, text: String(c.text || '').trim() };
        })
        .filter((s) => s.text);
      post({ type: 'segments', id: d.id, segments });
    }
  } catch (e) {
    post({ type: 'error', id: d.id, message: String(e?.message || e) });
  }
};
