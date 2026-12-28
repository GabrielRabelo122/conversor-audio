// Link do Google Drive: enquanto o servidor baixa o arquivo, o navegador já o recebe em partes
// (retomável). A cópia do servidor é apagada em seguida.
const API = globalThis.APP_CONFIG?.apiBase || '';
const PART_BYTES = 8 * 1024 * 1024;
const MAX_TRIES = 6;

class Refused extends Error {} // erro definitivo: não adianta tentar de novo

const pause = (ms, signal) => new Promise((resolve, reject) => {
  const stop = () => { clearTimeout(t); reject(signal.reason); };
  const t = setTimeout(() => { signal.removeEventListener('abort', stop); resolve(); }, ms);
  signal.addEventListener('abort', stop, { once: true });
});

async function request(path, opts, read) {
  const res = await fetch(API + path, opts);
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    const msg = data.error || `Erro ${res.status}`;
    throw res.status >= 500 || res.status === 429 ? new Error(msg) : new Refused(msg);
  }
  return read(res);
}

async function retry(signal, fn) {
  for (let i = 1; ; i++) {
    signal.throwIfAborted();
    try {
      return await fn();
    } catch (err) {
      if (signal.aborted || err instanceof Refused) throw err;
      if (i >= MAX_TRIES) throw new Error('A conexão com o servidor caiu. Tente de novo.');
      await pause(Math.min(1000 * 2 ** (i - 1), 10_000), signal);
    }
  }
}

/** Baixa o link e devolve um File. onProgress(texto, fração|null). */
export async function fetchDriveFile(url, { signal, onProgress, maxBytes = Infinity, tooBig }) {
  const json = (r) => r.json();
  onProgress('Abrindo o link…', null);
  let id = null;
  try {
    let imp;
    try {
      // Sem `signal`: se cancelar aqui, ainda precisamos do id para apagar a cópia do servidor.
      ({ import: imp } = await request('/api/imports', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url, anyMedia: true }),
      }, json));
    } catch (err) {
      throw err instanceof TypeError ? new Error('Não consegui falar com o servidor. Tente de novo.') : err;
    }
    id = imp.id;
    // As partes vêm para o navegador enquanto o servidor ainda baixa do Drive.
    let parts = null;
    let next = 0;
    let got = 0;
    const show = () => onProgress(`Chegando do Drive… ${Math.floor(100 * got / imp.total)}%`, got / imp.total, imp.name);
    const pull = async (path) => {
      while (next < parts.length) {
        const i = next;
        const from = i * PART_BYTES;
        const to = Math.min(imp.total, from + PART_BYTES) - 1;
        if (imp.received <= to) return; // ainda não chegou ao servidor
        next++;
        parts[i] = await retry(signal, async () => {
          const blob = await request(path, { signal, headers: { Range: `bytes=${from}-${to}` } }, (r) => r.blob());
          if (blob.size !== to - from + 1) throw new Error('Parte incompleta');
          return blob;
        });
        got += to - from + 1;
        show();
      }
    };
    let failure = null;
    const pulling = new Set();
    const feed = () => {
      while (pulling.size < 3 && next < parts.length && imp.received > Math.min(imp.total, (next + 1) * PART_BYTES) - 1) {
        const p = pull(`/api/imports/${id}/data`).catch((err) => { failure ||= err; }).finally(() => pulling.delete(p));
        pulling.add(p);
      }
    };
    while (imp.status === 'downloading') {
      if (imp.total > maxBytes) throw new Error(tooBig);
      if (failure) throw failure;
      if (imp.total) {
        parts ||= new Array(Math.ceil(imp.total / PART_BYTES));
        feed();
      }
      if (imp.total) show(); else onProgress('Chegando do Drive…', null, imp.name);
      await pause(500, signal);
      ({ import: imp } = await retry(signal, () => request(`/api/imports/${id}`, { signal }, json)));
    }
    if (imp.status !== 'done') throw new Error(imp.error || 'Falha ao baixar do Drive.');
    const { size, name } = imp.file;
    if (size > maxBytes) throw new Error(tooBig);

    imp.total = imp.received = size;
    parts ||= new Array(Math.ceil(size / PART_BYTES));
    while (next < parts.length || pulling.size) {
      if (failure) throw failure;
      feed();
      await Promise.race(pulling);
    }
    if (failure) throw failure;
    return new File(parts, name);
  } finally {
    if (id) fetch(`${API}/api/imports/${id}`, { method: 'DELETE' }).catch(() => {});
  }
}
