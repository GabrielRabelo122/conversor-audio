// Link do Google Drive nas ferramentas de vídeo: o servidor baixa o arquivo, o navegador o recebe
// em partes (retomável) e a cópia do servidor é apagada em seguida.
const API = (window.APP_CONFIG && window.APP_CONFIG.apiBase) || '';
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
    while (imp.status === 'downloading') {
      if (imp.total > maxBytes) throw new Error(tooBig);
      onProgress(imp.total ? `Baixando do Drive… ${Math.floor(100 * imp.received / imp.total)}%` : 'Baixando do Drive…', imp.total ? imp.received / imp.total / 2 : null, imp.name);
      await pause(500, signal);
      ({ import: imp } = await retry(signal, () => request(`/api/imports/${id}`, { signal }, json)));
    }
    if (imp.status !== 'done') throw new Error(imp.error || 'Falha ao baixar do Drive.');
    const { size, name } = imp.file;
    if (size > maxBytes) throw new Error(tooBig);

    const parts = new Array(Math.ceil(size / PART_BYTES));
    let next = 0;
    let got = 0;
    const worker = async () => {
      while (next < parts.length) {
        const i = next++;
        const from = i * PART_BYTES;
        const to = Math.min(size, from + PART_BYTES) - 1;
        parts[i] = await retry(signal, async () => {
          const blob = await request(`/api/files/${id}/audio`, { signal, headers: { Range: `bytes=${from}-${to}` } }, (r) => r.blob());
          if (blob.size !== to - from + 1) throw new Error('Parte incompleta');
          return blob;
        });
        got += to - from + 1;
        onProgress(`Trazendo para o navegador… ${Math.floor(100 * got / size)}%`, 0.5 + got / size / 2, name);
      }
    };
    onProgress('Trazendo para o navegador… 0%', 0.5, name);
    await Promise.all(Array.from({ length: Math.min(3, parts.length) }, worker));
    return new File(parts, name);
  } finally {
    if (id) fetch(`${API}/api/imports/${id}`, { method: 'DELETE' }).catch(() => {});
  }
}

/** Liga um formulário de link. Devolve { busy, cancel }. */
export function bindDriveForm(form, { onFile, onError, onChange, canStart, ...limits }) {
  const input = form.querySelector('input');
  const button = form.querySelector('button');
  const status = form.querySelector('.drive-status');
  const label = button.textContent;
  let ctl = null;
  const api = { get busy() { return !!ctl; }, cancel() { ctl?.abort(new DOMException('Cancelado', 'AbortError')); } };

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (ctl) return api.cancel();
    const url = input.value.trim();
    if (!url) return input.focus();
    if (!canStart()) return;
    const mine = new AbortController();
    ctl = mine;
    button.textContent = 'Cancelar'; input.disabled = true; onError(''); onChange();
    let file = null;
    try {
      file = await fetchDriveFile(url, {
        ...limits, signal: mine.signal,
        onProgress: (text) => { status.hidden = false; status.textContent = text; },
      });
    } catch (err) {
      if (!mine.signal.aborted) onError(err.message);
    }
    ctl = null;
    button.textContent = label; input.disabled = false; status.hidden = true;
    onChange();
    if (file && !mine.signal.aborted) { input.value = ''; onFile(file); }
  });
  return api;
}
