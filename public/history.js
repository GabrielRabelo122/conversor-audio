// Os últimos arquivos criados, guardados neste navegador: continuam aqui depois de fechar a página.
import { h, sizeText, toast, isVideoFile } from '/ui.js';

const KEEP = 15;
const box = document.getElementById('recent');
const urls = new Map(); // id -> endereço para baixar

let opening = null;
function db() {
  opening ||= new Promise((ok, no) => {
    const r = indexedDB.open('conviva-arquivos', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('arquivos', { keyPath: 'id' });
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  });
  return opening;
}

/** Abre uma transação; resolve quando ela foi gravada de verdade. */
async function tx(mode, work) {
  const d = await db();
  return new Promise((ok, no) => {
    const t = d.transaction('arquivos', mode);
    let out;
    t.oncomplete = () => ok(out?.result);
    t.onabort = t.onerror = () => no(t.error);
    out = work(t.objectStore('arquivos'));
  });
}

const all = async () => (await tx('readonly', (s) => s.getAll())).sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1));

/** Guarda um arquivo pronto. `replace` é o id da versão anterior do mesmo arquivo. Devolve o id, ou null. */
export async function remember(blob, name, { replace } = {}) {
  const at = Date.now();
  const id = `${at}-${Math.random().toString(36).slice(2)}`;
  try {
    navigator.storage?.persist?.().catch(() => {}); // pede ao navegador para não limpar sozinho
    await tx('readwrite', (s) => { if (replace) s.delete(replace); return s.put({ id, at, name, size: blob.size, blob }); });
    const old = (await all()).slice(KEEP);
    if (old.length) await tx('readwrite', (s) => { for (const o of old) s.delete(o.id); });
    await draw();
    return id;
  } catch (err) {
    console.warn('Últimos arquivos:', err);
    toast(`Não coube nos últimos arquivos: ${name}. Baixe agora para não perder.`);
    return null;
  }
}

/** O arquivo guardado, ou null se já saiu da lista. */
export async function recall(id) {
  try { return (await tx('readonly', (s) => s.get(id)))?.blob || null; } catch { return null; }
}

async function forget(id) {
  await tx('readwrite', (s) => s.delete(id));
  await draw();
}

function ago(at) {
  const d = new Date(at);
  const hour = d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(at).setHours(0, 0, 0, 0)) / 864e5);
  return days === 0 ? `hoje, ${hour}` : days === 1 ? `ontem, ${hour}` : `${d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })}, ${hour}`;
}

function row(f) {
  const url = URL.createObjectURL(f.blob);
  urls.set(f.id, url);
  const see = h('button', { type: 'button', class: 'btn', text: 'Abrir', onclick: () => {
    const open = li.querySelector('.see');
    if (open) { open.remove(); see.textContent = 'Abrir'; return; }
    li.append(h('div', { class: 'see' }, h(isVideoFile(f) ? 'video' : 'audio', { src: url, controls: true, playsinline: true })));
    see.textContent = 'Fechar';
  } });
  let sure = null;
  const del = h('button', { type: 'button', class: 'btn', text: 'Excluir', 'aria-label': `Excluir ${f.name}`, onclick: () => {
    if (sure) { clearTimeout(sure); forget(f.id).catch((err) => { console.warn(err); toast('Não consegui excluir. Tente de novo.'); }); return; }
    del.textContent = 'Excluir mesmo?';
    del.setAttribute('aria-label', `Confirmar: excluir ${f.name}`);
    sure = setTimeout(() => { sure = null; del.textContent = 'Excluir'; del.setAttribute('aria-label', `Excluir ${f.name}`); }, 4000);
  } });
  const li = h('li', { 'data-id': f.id }, h('div', { class: 'line' },
    h('div', { class: 'file-id' }, h('b', { text: f.name, title: f.name }), h('small', { text: `${ago(f.at)}, ${sizeText(f.size)}` })),
    h('div', { class: 'acts' }, del, see, h('a', { class: 'btn go', href: url, download: f.name, text: 'Baixar' }))));
  return li;
}

/** Só mexe nas linhas que mudaram: um vídeo aberto continua tocando. */
let last = Promise.resolve();
function draw() {
  last = last.catch(() => {}).then(async () => {
    const list = await all();
    const ul = box.querySelector('ul');
    const have = new Map([...ul.children].map((li) => [li.dataset.id, li]));
    for (const [id, li] of have) if (!list.some((f) => f.id === id)) { li.remove(); have.delete(id); URL.revokeObjectURL(urls.get(id)); urls.delete(id); }
    list.forEach((f, i) => { const li = have.get(f.id) || row(f); if (ul.children[i] !== li) ul.insertBefore(li, ul.children[i] || null); });
    box.hidden = !list.length;
  });
  return last;
}

draw().catch((err) => console.warn('Últimos arquivos:', err));
document.addEventListener('visibilitychange', () => { if (!document.hidden) draw().catch(() => {}); }); // criados em outra aba
