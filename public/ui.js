// Peças de interface usadas nas duas abas.

/** Cria um elemento. props: atributos; on*: eventos; text; class; chaves com valor null/false são ignoradas. */
export function h(tag, props = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'text') e.textContent = v;
    else if (k === 'value') e.value = v;
    else e.setAttribute(k === 'class' ? 'class' : k, v === true ? '' : v);
  }
  e.append(...children.flat().filter((c) => c != null && c !== false));
  return e;
}

/** Grupo de botões em que só um fica marcado. items: [valor, rótulo, detalhe, enfeite]. */
export function choices(label, items, current, onPick, { cols = 3, key = label } = {}) {
  return h('div', { class: `opts c${cols}`, role: 'group', 'aria-label': label }, items.map(([value, text, small, extra]) =>
    h('button', { type: 'button', 'aria-pressed': String(value === current), 'data-key': `${key}:${value}`, onclick: () => onPick(value) },
      extra, h('span', { text }), small ? h('small', { text: small }) : null)));
}

export function toggle(title, small, on, onChange, key) {
  return h('div', { class: 'row' }, h('span', {}, h('b', { text: title }), small ? h('small', { text: small }) : null),
    h('button', { type: 'button', class: 'sw', role: 'switch', 'aria-checked': String(on), 'aria-label': title, 'data-key': key, onclick: () => onChange(!on) }, h('i')));
}

const dlg = document.getElementById('sheet');
let current = null;

/**
 * Abre o pop-up. view: { title(), sub(), progress(), body(), action(): {label, run, disabled}, wide, onClose }.
 * refresh() redesenha tudo; tick() só o topo (progresso) e o botão, sem atrapalhar quem está digitando.
 */
export function openSheet(view) {
  current?.onClose?.();
  current = view;
  dlg.classList.toggle('wide', !!view.wide);
  refreshSheet();
  dlg.scrollTop = 0;
  if (!dlg.open) dlg.showModal();
}

export function closeSheet() { if (dlg.open) dlg.close(); }
export const sheetView = () => (dlg.open ? current : null);

function top() {
  const p = current.progress?.();
  const bar = h('i');
  if (p != null) bar.style.width = `${Math.round(p * 100)}%`;
  return h('div', { class: 'sheet-top' },
    h('div', { class: 'top' },
      h('span', {}, h('b', { id: 'sheetTitle', text: current.title() }), h('small', { id: 'sheetSub', role: 'status', text: current.sub?.() || '' })),
      h('button', { type: 'button', class: 'x', 'aria-label': 'Fechar', 'data-key': 'fechar', onclick: closeSheet, text: '×' })),
    p != null ? h('div', { class: 'bar' }, bar) : null);
}
function action() {
  const a = current.action?.();
  return h('div', { class: 'sheet-action' }, a ? h('button', { type: 'button', id: 'sheetGo', class: 'btn go full', 'data-key': 'ir', disabled: a.disabled, onclick: a.run, text: a.label }) : null);
}

export function refreshSheet() {
  if (!current) return;
  const key = dlg.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  const at = dlg.scrollTop;
  dlg.replaceChildren(top(), ...[current.body()].flat().filter(Boolean), action());
  dlg.scrollTop = at;
  if (key) dlg.querySelector(`[data-key="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
}

export function tickSheet() {
  if (!sheetView()) return;
  const swap = (sel, make) => {
    const old = dlg.querySelector(sel);
    const key = old?.contains(document.activeElement) ? document.activeElement.dataset.key : null;
    const fresh = make();
    if (old && !old.isEqualNode(fresh)) { old.replaceWith(fresh); if (key) fresh.querySelector(`[data-key="${key}"]`)?.focus({ preventScroll: true }); }
  };
  swap('.sheet-top', top);
  swap('.sheet-action', action);
}

dlg.addEventListener('close', () => { const c = current; current = null; dlg.replaceChildren(); c?.onClose?.(); });
let pressedOutside = false;
const outside = (e) => { const r = dlg.getBoundingClientRect(); return e.target === dlg && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom); };
dlg.addEventListener('pointerdown', (e) => { pressedOutside = outside(e); });
dlg.addEventListener('click', (e) => { if (pressedOutside && outside(e)) closeSheet(); });

/** Área de soltar arquivos: a mão, e também o resto da aba enquanto ela estiver aberta. */
export function bindHand(root, onFiles) {
  const hand = root.querySelector('.hand');
  const input = root.querySelector('input[type=file]');
  input.addEventListener('change', () => { const f = [...input.files]; input.value = ''; if (f.length) onFiles(f); });
  let depth = 0;
  const over = (on) => hand.classList.toggle('over', on);
  window.addEventListener('dragenter', () => { if (!root.hidden) { depth++; over(true); } });
  window.addEventListener('dragleave', () => { depth = Math.max(0, depth - 1); if (!depth) over(false); });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault(); // sem isto o navegador abriria o arquivo
    depth = 0; over(false);
    const f = [...(e.dataTransfer?.files || [])];
    if (!root.hidden && !dlg.open && f.length) onFiles(f);
  });
}

let toastTimer = null;
export function toast(msg) {
  const a = document.getElementById('alert');
  a.textContent = msg || '';
  a.hidden = !msg;
  clearTimeout(toastTimer);
  if (msg) toastTimer = setTimeout(() => { a.hidden = true; }, 9000);
}

export const isVideoFile = (f) => (/\.(mp4|mov|webm|mkv|avi|m4v|mpe?g|wmv|flv|3gp|mts|m2ts)$/i.test(f.name || '') || (/^video\//.test(f.type || '') && !/\.(m4a|mp3|wav|ogg|oga|opus|aac|flac)$/i.test(f.name || '')));

export function sizeText(b) { return (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${b >= 1e7 ? Math.round(b / 1e6) : (b / 1e6).toFixed(1)} MB`).replace('.', ','); }

export function saveUrl(url, name) {
  const a = h('a', { href: url, download: name });
  document.body.append(a); a.click(); a.remove();
}
