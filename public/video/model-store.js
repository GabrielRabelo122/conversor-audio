// Baixa o motor de legenda (250 MB) em partes simultâneas e guarda cada parte assim que chega.
// Cancelar, trocar de aba ou cair a internet não perde o que já veio. No fim, o arquivo inteiro vai
// para o cache que o transformers.js consulta.
const BASE = 'https://huggingface.co/onnx-community/whisper-small_timestamped/resolve/main/onnx/';
const FILES = [['encoder_model_quantized.onnx', 92240498], ['decoder_model_merged_quantized.onnx', 156795750]];
const TOTAL = FILES.reduce((s, [, n]) => s + n, 0);
const PART = 6 << 20;
const LANES = 6;
const TRIES = 6;
const STALL = 30000;

const listeners = new Set();
let task = null;
let got = 0;

/** { got, total } enquanto baixa; null quando não há nada baixando. */
export const modelProgress = () => (task ? { got, total: TOTAL } : null);
export function onModel(fn) { listeners.add(fn); }
const tell = () => { for (const fn of listeners) fn(modelProgress()); };

/** Baixa o que faltar. Chamadas repetidas dividem o mesmo trabalho. */
export function getModel() {
  if (!task) {
    got = 0;
    task = fetchAll().finally(() => { task = null; tell(); });
    tell();
  }
  return task;
}

async function fetchAll() {
  let store; let parts;
  try {
    [store, parts] = await Promise.all([caches.open('transformers-cache'), caches.open('legenda-partes')]);
  } catch { return; } // navegação privada: o próprio motor baixa, sem guardar
  const todo = [];
  for (const [name, size] of FILES) {
    const url = BASE + name;
    if (await store.match(url)) { got += size; continue; }
    for (let from = 0; from < size; from += PART) {
      const p = { url, size, from, to: Math.min(size, from + PART) - 1 };
      p.key = `${url}?parte=${from}-${p.to}`;
      if (await parts.match(p.key)) got += p.to - from + 1; else todo.push(p);
    }
  }
  tell();
  let failed = null;
  const lane = async () => {
    for (let p = todo.shift(); p && !failed; p = todo.shift()) {
      try { await fetchPart(p, parts); } catch (err) { failed ||= err; }
    }
  };
  await Promise.all(Array.from({ length: LANES }, lane));
  if (failed) throw failed;
  for (const [name, size] of FILES) {
    const url = BASE + name;
    if (await store.match(url)) continue;
    const keys = [];
    for (let from = 0; from < size; from += PART) keys.push(`${url}?parte=${from}-${Math.min(size, from + PART) - 1}`);
    const blob = new Blob(await Promise.all(keys.map(async (k) => (await parts.match(k)).blob())));
    if (blob.size !== size) { await caches.delete('legenda-partes'); throw new Error('O motor de legenda chegou incompleto. Tente de novo.'); }
    await store.put(url, new Response(blob, { headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(size) } }));
  }
  await caches.delete('legenda-partes');
}

async function fetchPart(p, parts) {
  const need = p.to - p.from + 1;
  for (let n = 1; ; n++) {
    let seen = 0;
    const ctl = new AbortController();
    let timer = setTimeout(() => ctl.abort(), STALL);
    try {
      const res = await fetch(p.url, { headers: { Range: `bytes=${p.from}-${p.to}` }, signal: ctl.signal });
      if (res.status !== 206) { ctl.abort(); throw new Error(`HTTP ${res.status}`); }
      const chunks = [];
      const reader = res.body.getReader();
      for (let r = await reader.read(); !r.done; r = await reader.read()) {
        clearTimeout(timer); timer = setTimeout(() => ctl.abort(), STALL); // parou de chegar: pede de novo
        chunks.push(r.value); seen += r.value.length; got += r.value.length;
        tell();
      }
      if (seen !== need) throw new Error('parte incompleta');
      await parts.put(p.key, new Response(new Blob(chunks)));
      return;
    } catch (err) {
      got -= seen;
      if (err.name === 'QuotaExceededError') throw new Error('Falta espaço no disco para guardar o motor de legenda.');
      if (n >= TRIES) throw new Error('Não consegui baixar o motor de legenda. Verifique a internet e tente de novo.');
      await new Promise((ok) => setTimeout(ok, 700 * 2 ** (n - 1)));
    } finally { clearTimeout(timer); }
  }
}
