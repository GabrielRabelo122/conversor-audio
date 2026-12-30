// Os últimos arquivos criados, guardados neste navegador: continuam aqui depois de fechar a página.
import { h, sizeText, toast, isVideoFile } from '/ui.js';
import { sweepOutputs } from '/video/native.js';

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
  opening.catch(() => { opening = null; }); // tenta abrir de novo da próxima vez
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

// Conversões e cortes têm cada um a sua conta: 20 cortes de uma vez não apagam as conversões.
const isCut = (f) => (f.kind ? f.kind === 'corte' : / - corte \d+/.test(f.name));

/**
 * Guarda um arquivo pronto. `replace` é o id da versão anterior; `id` fixo evita guardar duas vezes o mesmo.
 * Devolve o id, ou null se o arquivo em si não coube (aí fica só o registro do nome).
 */
export async function remember(blob, name, { replace, id: fixed, kind, sameName } = {}) {
  const at = Date.now();
  const id = fixed || `${at}-${Math.random().toString(36).slice(2)}`;
  const item = { id, at, name, size: blob.size, kind };
  try {
    // Corte refeito depois de fechar a página: a cópia gravada no último instante sai, para não aparecer duas vezes.
    const twins = sameName ? (await all()).filter((f) => isCut(f) && f.name === name) : [];
    navigator.storage?.persist?.().catch(() => {}); // pede ao navegador para não limpar sozinho
    await tx('readwrite', (s) => { for (const t of twins) s.delete(t.id); if (replace) s.delete(replace); return s.put({ ...item, blob }); });
    await trim();
    return id;
  } catch (err) {
    console.warn('Últimos arquivos:', err);
    toast(`Não coube nos últimos arquivos: ${name}. Baixe agora para não perder.`);
    try {
      await tx('readwrite', (s) => s.put(item));
      await trim();
    } catch (e) { console.warn('Últimos arquivos:', e); }
    return null;
  }
}

async function trim() {
  const list = await all();
  const old = [true, false].flatMap((cut) => list.filter((f) => isCut(f) === cut).slice(KEEP));
  if (old.length) await tx('readwrite', (s) => { for (const o of old) s.delete(o.id); });
  await draw();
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

// Vídeo grande fica no disco privado do navegador e aqui vai só a referência: ele ainda está lá?
const readable = async (b) => { try { await b.slice(0, 1).arrayBuffer(); return true; } catch { return false; } };

function row(f) {
  const url = f.blob && URL.createObjectURL(f.blob);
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
    h('div', { class: 'file-id' }, h('b', { text: f.name, title: f.name }), h('small', { text: `${ago(f.at)}, ${sizeText(f.size)}${url ? '' : '. O arquivo não está guardado: converta de novo'}` })),
    h('div', { class: 'acts' }, del, url ? [see, h('a', { class: 'btn go', href: url, download: f.name, text: 'Baixar' })] : null)));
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
    for (const f of list) if (f.blob && !have.has(f.id) && !await readable(f.blob)) f.blob = null;
    list.forEach((f, i) => { const li = have.get(f.id) || row(f); if (ul.children[i] !== li) ul.insertBefore(li, ul.children[i] || null); });
    box.hidden = !list.length;
    jump.hidden = !list.length;
  });
  return last;
}

// Atalho no topo: no celular a lista fica bem abaixo da tela.
const jump = document.getElementById('toRecent');
jump.addEventListener('click', () => box.scrollIntoView({ behavior: 'smooth' }));

draw().catch((err) => console.warn('Últimos arquivos:', err));
// Só limpa o disco depois de saber o que a lista ainda usa (sem a lista, não apaga nada).
all().then((list) => sweepOutputs(new Set(list.map((f) => f.blob?.name)))).catch((err) => console.warn('Limpeza:', err));
document.addEventListener('visibilitychange', () => { if (!document.hidden) draw().catch(() => {}); }); // criados em outra aba
