// Baixa arquivos compartilhados do Google Drive ("qualquer pessoa com o link"), sem login nem chave de API.
// O endereço baixado é sempre montado a partir do id do arquivo: o servidor nunca acessa uma URL livre do usuário.
import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

export const DRIVE_BASE = 'https://drive.usercontent.google.com';
const MAX_REDIRECTS = 5;
const MAX_FAILURES = 5; // falhas seguidas sem receber nada
const STALL_MS = 60_000;

export class DriveError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const NOT_A_LINK = 'Este não é um link de arquivo do Google Drive.';
const PRIVATE = 'O Drive não liberou este arquivo. No Drive, abra Compartilhar e escolha "Qualquer pessoa com o link".';

export function parseDriveLink(text) {
  let url;
  try {
    const t = String(text || '').trim();
    url = new URL(/^https?:\/\//i.test(t) ? t : `https://${t}`);
  } catch {
    throw new DriveError(400, NOT_A_LINK);
  }
  if (!['drive.google.com', 'docs.google.com', 'drive.usercontent.google.com'].includes(url.hostname)) {
    throw new DriveError(400, NOT_A_LINK);
  }
  if (/\/folders\//.test(url.pathname) || url.pathname.startsWith('/folderview')) {
    throw new DriveError(400, 'Este link é de uma pasta. Abra a pasta e copie o link de cada áudio.');
  }
  if (/^\/(document|spreadsheets|presentation|forms)\//.test(url.pathname)) {
    throw new DriveError(400, 'Este link é de um documento do Google, não de um áudio.');
  }
  const id = /\/file\/(?:u\/\d+\/)?d\/([\w-]+)/.exec(url.pathname)?.[1] || url.searchParams.get('id');
  if (!id || !/^[\w-]{10,200}$/.test(id)) throw new DriveError(400, NOT_A_LINK);
  const key = url.searchParams.get('resourcekey');
  return { id, resourceKey: key && /^[\w-]{1,100}$/.test(key) ? key : null };
}

export function fileNameFrom(disposition) {
  const star = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(disposition || '');
  if (star) {
    try { return decodeURIComponent(star[1].trim()); } catch { /* usa o nome simples */ }
  }
  const plain = /filename\s*=\s*"((?:[^"\\]|\\.)*)"/i.exec(disposition || '')?.[1];
  // Cabeçalhos HTTP chegam como latin1; o Drive envia UTF-8.
  return plain ? Buffer.from(plain.replace(/\\(.)/g, '$1'), 'latin1').toString('utf8') : null;
}

function hostAllowed(url, base) {
  if (url.origin === new URL(base).origin) return true;
  return url.protocol === 'https:' && (url.hostname === 'drive.google.com' || url.hostname.endsWith('.googleusercontent.com')
    || url.hostname === 'drive.usercontent.google.com');
}

async function request(link, { base, offset, signal }) {
  let url = new URL('/download', base);
  url.searchParams.set('id', link.id);
  url.searchParams.set('export', 'download');
  url.searchParams.set('confirm', 't'); // dispensa a página "arquivo grande demais para o antivírus"
  if (link.resourceKey) url.searchParams.set('resourcekey', link.resourceKey);

  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const res = await fetch(url, {
      redirect: 'manual', signal,
      headers: { 'Accept-Encoding': 'identity', ...(offset ? { Range: `bytes=${offset}-` } : {}) },
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      await res.body?.cancel();
      url = new URL(res.headers.get('location'), url);
      if (!hostAllowed(url, base)) throw new DriveError(403, PRIVATE); // normalmente a tela de login
      continue;
    }
    return res;
  }
  throw new DriveError(502, 'O Drive redirecionou vezes demais. Tente de novo.');
}

async function rejectBadResponse(res) {
  if (res.status === 401 || res.status === 403) {
    await res.body?.cancel();
    throw new DriveError(403, PRIVATE);
  }
  if (res.status === 404) {
    await res.body?.cancel();
    throw new DriveError(404, 'Arquivo não encontrado no Drive. Confira o link e se ele está compartilhado.');
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`Drive respondeu ${res.status}`); // temporário: tenta de novo
  }
  if ((res.headers.get('content-type') || '').startsWith('text/html') && !res.headers.get('content-disposition')) {
    // Página no lugar do arquivo: cota excedida ou pedido de login.
    let html = '';
    for await (const chunk of res.body) {
      html += Buffer.from(chunk).toString('utf8');
      if (html.length > 200_000) break;
    }
    if (/quota|too many users|cota|muitos usu/i.test(html)) {
      throw new DriveError(429, 'O Drive bloqueou este arquivo por excesso de downloads. Tente mais tarde ou faça uma cópia dele no seu Drive.');
    }
    throw new DriveError(403, PRIVATE);
  }
}

// Baixa para `dest` em streaming. Se a conexão cair, continua de onde parou.
// onInfo({ name, total }) é chamado antes de gravar e pode lançar erro para recusar o arquivo.
export async function downloadDrive(link, dest, { base = DRIVE_BASE, signal, maxBytes, onInfo, onProgress, retryMs = 1000 }) {
  let received = 0;
  let total = null;
  let info = false;
  let failures = 0;
  const fh = await fs.promises.open(dest, 'wx');
  try {
    for (;;) {
      signal?.throwIfAborted();
      const before = received;
      const stall = new AbortController();
      const onAbort = () => stall.abort();
      signal?.addEventListener('abort', onAbort, { once: true });
      let timer = setTimeout(() => stall.abort(), STALL_MS);
      try {
        const res = await request(link, { base, offset: received, signal: stall.signal });
        await rejectBadResponse(res);
        if (received && res.status !== 206) { // servidor ignorou o Range: recomeça
          received = 0;
          await fh.truncate(0);
        }
        if (!info) {
          total = Number(res.headers.get('content-length')) || null;
          await onInfo?.({ name: fileNameFrom(res.headers.get('content-disposition')), total });
          info = true;
        }
        for await (const chunk of res.body) {
          clearTimeout(timer);
          timer = setTimeout(() => stall.abort(), STALL_MS);
          if (received + chunk.length > maxBytes) throw new DriveError(413, 'Arquivo maior que o limite permitido.');
          await fh.write(chunk, 0, chunk.length, received);
          received += chunk.length;
          onProgress?.(received);
        }
        if (total && received < total) throw new Error('Download incompleto');
        if (!received) throw new DriveError(422, 'O arquivo do Drive está vazio.');
        return received;
      } catch (err) {
        if (signal?.aborted) throw err;
        if (Number.isInteger(err.status)) throw err;
        failures = received > before ? 1 : failures + 1;
        if (failures >= MAX_FAILURES) throw new DriveError(502, 'Não consegui baixar do Drive. Verifique a internet do servidor e tente de novo.');
        await sleep(retryMs * 2 ** (failures - 1), undefined, { signal });
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      }
    }
  } finally {
    await fh.close();
  }
}
