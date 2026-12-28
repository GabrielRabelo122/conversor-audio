// Aba "Cortar vídeo": recebe o vídeo (e o áudio da mesa), pergunta no pop-up e gera os cortes prontos para postar.
import { Engine } from './engine.js';
import { probeMedia, extractPcm, runSync, exportTake, exportCut, canCopyFor } from './pipeline.js';
import { detectPauses, pickCuts, endOnSentence } from './planner-cuts.js';
import { firstPhrase, slugify, toVideoTimeline } from './transcript.js';
import { transcribeAudio, SAMPLE_RATE } from './transcribe-core.js';
import { createTranscriber } from './transcribe-client.js';
import { buildCaptions, toAss, layoutFor, logoSpot, fontUrl, FONTS, DEFAULT_LOOK, LETTER, LINE, COLORS, isColor, edgeFor } from './captions.js';
import { fetchDriveFile } from './drive-link.js';
import { makeZip } from './zip.js';
import { h, choices, toggle, openSheet, closeSheet, refreshSheet, tickSheet, sheetView, bindHand, toast, isVideoFile, sizeText, saveUrl } from '/ui.js';

const $ = (id) => document.getElementById(id);
const STORE = 'comunicacao-conviva:cortes';
const LENGTHS = { curto: [15, 30, 'Até 30 s'], medio: [30, 60, '30 a 60 s'], longo: [60, 180, '1 a 3 min'] };
const MAX_WHOLE = 1.5e9; // o vídeo pronto fica na memória do navegador
const MAX_ZIP = 7e8;
const CHECK_SEC = 12; // prévia para conferir o som

const opts = {
  goal: 'cortes', dest: 'instagram', n: 5, len: 'medio', caption: 'com', logo: true, frame: 0.5, ...DEFAULT_LOOK,
  ...(() => { try { return JSON.parse(localStorage.getItem(STORE)) || {}; } catch { return {}; } })(),
};
if (!FONTS[opts.font]) opts.font = 'montserrat';
for (const k of ['color', 'accent']) if (!isColor(opts[k])) opts[k] = DEFAULT_LOOK[k];
if (!LENGTHS[opts.len]) opts.len = 'medio';
const save = () => { try { localStorage.setItem(STORE, JSON.stringify({ ...opts, goal: 'cortes', frame: 0.5 })); } catch { /* modo privado */ } };

const engine = new Engine({ onStatus: () => {} });
let job = null;      // { video, sound } em preparo ou prontos
let run = null;      // geração em andamento ou terminada
const vertical = () => opts.dest === 'instagram';

const clock = (s) => { const t = Math.max(0, Math.round(s)); const hh = Math.floor(t / 3600); const mm = Math.floor((t % 3600) / 60); return `${hh ? `${hh}:${String(mm).padStart(2, '0')}` : mm}:${String(t % 60).padStart(2, '0')}`; };
const baseName = (s) => s.replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N} ._-]+/gu, ' ').replace(/\s+/g, ' ').trim() || 'video';
const firstLine = (err) => String(err?.message || err).split('\n')[0];

// ---------- Entrada ----------

/** Um arquivo do aparelho ou um link. ready resolve com o File; falhas ficam em error. */
function makeSource({ file, url }) {
  const s = { file: file || null, name: file?.name || 'Arquivo do Google Drive', size: file?.size || 0, stage: '', pct: file ? 1 : 0, error: '', ctl: new AbortController() };
  s.ready = file ? Promise.resolve(file) : fetchDriveFile(url, {
    signal: s.ctl.signal,
    onProgress: (text, f, name) => { s.stage = text; s.pct = f || 0; if (name) s.name = name; tickSheet(); run?.onArrive?.(); },
  }).then((f) => { Object.assign(s, { file: f, name: f.name, size: f.size, stage: '', pct: 1 }); return f; });
  s.ready.catch((err) => { if (!s.ctl.signal.aborted) s.error = err.message; tickSheet(); });
  return s;
}

function dropSource(s) {
  if (!s) return;
  s.ctl.abort(new DOMException('Cancelado', 'AbortError'));
  if (s.url) URL.revokeObjectURL(s.url);
}

function begin(video, sound) {
  if (run?.busy) { toast('Espere terminar ou cancele antes de colocar outro vídeo.'); return; }
  toast('');
  leave();
  job = { video: makeSource(video), sound: sound ? makeSource(sound) : null };
  opts.goal = 'cortes'; opts.frame = 0.5;
  loadInfo(job);
  ask();
}

/** Lê duração e tamanho da imagem assim que o vídeo chega, para o pop-up e a prévia. */
async function loadInfo(j) {
  try {
    const f = await j.video.ready;
    if (j !== job) return;
    j.video.url = URL.createObjectURL(f);
    if (sheetView()?.cut) refreshSheet();
    j.info = await probeMedia(engine, f);
    if (!j.info.hasVideo) throw new Error('Este arquivo não tem imagem. Escolha um vídeo.');
  } catch (err) {
    if (j === job && !j.video.ctl.signal.aborted) j.video.error = firstLine(err);
  }
  if (j === job && sheetView()?.cut) refreshSheet();
}

function onFiles(list) {
  const vids = list.filter(isVideoFile);
  const auds = list.filter((f) => !isVideoFile(f));
  if (!vids.length) { toast('Falta o vídeo. Solte o vídeo junto com o áudio da mesa.'); return; }
  const sound = auds[0] || vids[1];
  begin({ file: vids[0] }, sound && { file: sound });
  if (list.length > 2) toast('Usei só o primeiro vídeo e o primeiro áudio.');
}

function leave() {
  dropSource(job?.video); dropSource(job?.sound);
  job = null;
  clearRun();
  $('cutWork').hidden = true; $('cutHome').hidden = false;
}

// ---------- Pop-up ----------

let addingSound = false;

function setSound(src) { dropSource(job.sound); job.sound = src && makeSource(src); job.sync = null; addingSound = false; if (!src) opts.goal = 'cortes'; refreshSheet(); }

function soundBox() {
  const s = job.sound;
  if (s) return h('div', { class: 'som' }, h('div', {}, h('span', {}, h('b', { text: s.name }), h('small', { class: s.error ? 'err' : '', text: s.error || s.stage || 'O som da câmera sai e entra este, já sincronizado' })), h('button', { type: 'button', class: 'btn', 'data-key': 'tirar', text: 'Tirar', onclick: () => setSound(null) })));
  const file = h('input', { type: 'file', class: 'vh', id: 'soundInput', accept: 'audio/*,video/*', onchange: (e) => { if (e.target.files[0]) setSound({ file: e.target.files[0] }); } });
  return h('div', { class: 'som' },
    h('div', {}, h('span', {}, h('b', { text: 'Tem o áudio da mesa de som?' }), h('small', { text: 'Ele entra no lugar do som da câmera' })),
      addingSound ? null : h('button', { type: 'button', class: 'btn', 'data-key': 'somar', text: 'Adicionar', onclick: () => { addingSound = true; refreshSheet(); } })),
    addingSound ? h('form', { onsubmit: (e) => { e.preventDefault(); const v = e.target.querySelector('[type=text]').value.trim(); if (v) setSound({ url: v }); } },
      h('input', { type: 'text', inputmode: 'url', placeholder: 'Link do Drive', 'aria-label': 'Link do áudio da mesa', 'data-key': 'linksom' }),
      h('button', { class: 'btn', text: 'Usar link' }), h('label', { class: 'btn' }, 'Arquivo', file)) : null);
}

/** Amostra ao vivo: enquadramento, logo e legenda no lugar em que vão ficar. */
function lookBox() {
  const v = vertical();
  const l = layoutFor(v, opts.font);
  const video = job.video.url ? h('video', { src: job.video.url, muted: true, playsinline: true, preload: 'metadata', 'aria-hidden': 'true' }) : null;
  const wide = job.info && job.info.width / job.info.height > 9 / 16 + 0.01;
  if (video) {
    video.muted = true;
    video.addEventListener('loadedmetadata', () => { video.currentTime = Math.min(video.duration * 0.4 || 0, 1200); });
    video.style.objectPosition = `${opts.frame * 100}% 50%`;
  }
  const logo = opts.logo ? h('img', { src: '/brand/logo-video.png', alt: '' }) : null;
  if (logo) for (const [k, f] of Object.entries(logoSpot(v))) logo.style[k] = `${f * 100}%`;
  const cap = opts.caption !== 'sem' ? h('div', { class: `cap f-${opts.font}${opts.outline ? ' outline' : ''}${opts.shadow ? ' shadow' : ''}` }, 'A ', h('em', { text: 'graça' }), v ? ' de Deus\né para você' : ' de Deus é para você') : null;
  if (cap) {
    const em = cap.querySelector('em');
    em.style.color = opts.accent;
    if (opts.outline) { cap.style.webkitTextStrokeColor = edgeFor(opts.color); em.style.webkitTextStrokeColor = edgeFor(opts.accent); }
    if (opts.shadow && edgeFor(opts.color) === '#ffffff') cap.style.textShadow = '0 .06em .16em rgb(255 255 255/.75)';
  }
  if (cap) Object.assign(cap.style, { color: opts.color, fontSize: `${(l.em / l.w) * 100}cqw`, letterSpacing: `${LETTER}em`, lineHeight: LINE * (FONTS[opts.font].gap || 1), top: `${(l.y / l.h) * 100}%` });
  return h('div', { class: `look${v ? '' : ' flat'}` }, h('div', { class: `screen${v ? '' : ' flat'}`, id: 'preview' }, video, logo, cap),
    v && wide ? h('label', {}, 'Arraste para enquadrar quem fala', h('input', { type: 'range', id: 'frame', min: 0, max: 100, value: Math.round(opts.frame * 100), 'data-key': 'quadro', oninput: (e) => { opts.frame = e.target.value / 100; if (video) video.style.objectPosition = `${e.target.value}% 50%`; } })) : null);
}

/** Bolinhas de cor, mais uma livre. */
function swatches(label, key, set) {
  const listed = COLORS.some(([c]) => c === opts[key]);
  const dot = (c) => { const i = h('i'); i.style.background = c; return i; };
  const free = h('input', { type: 'color', class: 'vh', value: opts[key], 'aria-label': `${label}: outra cor`, 'data-key': `${key}:livre`, onchange: (e) => set(key, e.target.value) });
  return h('div', { class: 'row' }, h('span', {}, h('b', { text: label })), h('div', { class: 'dots', role: 'group', 'aria-label': label },
    COLORS.map(([c, name]) => h('button', { type: 'button', title: name, 'aria-label': name, 'aria-pressed': String(opts[key] === c), 'data-key': `${key}:${c}`, onclick: () => set(key, c) }, dot(c))),
    h('label', { class: listed ? 'any' : 'any on', title: 'Outra cor' }, listed ? null : dot(opts[key]), free)));
}

function ask() {
  const set = (k, v) => { opts[k] = v; save(); refreshSheet(); };
  addingSound = false;
  const cutOptions = () => {
    const long = job.info?.duration;
    const out = [
      h('h2', { text: 'Para onde vão os cortes?' }),
      choices('Destino', [['instagram', 'Instagram', 'em pé, 9:16', h('span', { class: 'shape' })], ['youtube', 'YouTube', 'deitado, 16:9', h('span', { class: 'shape flat' })]], opts.dest, (v) => set('dest', v), { cols: 2 }),
      h('h2', { text: 'Quantos cortes você quer?' }),
      h('div', { class: 'count' }, h('button', { type: 'button', 'aria-label': 'Menos um', 'data-key': 'menos', text: '−', onclick: () => set('n', Math.max(1, opts.n - 1)) }), h('output', { id: 'cutCount', text: opts.n }),
        h('button', { type: 'button', 'aria-label': 'Mais um', 'data-key': 'mais', text: '+', onclick: () => set('n', Math.min(20, opts.n + 1)) }), long ? h('span', { text: `de um vídeo de ${clock(long)}` }) : null),
      h('h3', { text: 'Duração de cada um' }), choices('Duração', Object.entries(LENGTHS).map(([k, v]) => [k, v[2]]), opts.len, (v) => set('len', v)),
      h('h2', { text: 'Com legenda?' }), choices('Legenda', [['com', 'Com legenda'], ['sem', 'Sem legenda'], ['duas', 'As duas versões']], opts.caption, (v) => set('caption', v)),
    ];
    if (opts.caption !== 'sem') {
      const fonts = choices('Letra da legenda', Object.entries(FONTS).map(([k, f]) => [k, f.label]), opts.font, (v) => set('font', v), { cols: 5, key: 'letra' });
      fonts.classList.add('fonts');
      [...fonts.children].forEach((b, i) => b.classList.add(`f-${Object.keys(FONTS)[i]}`));
      out.push(h('h3', { text: 'Letra da legenda' }), fonts, swatches('Cor do texto', 'color', set), swatches('Palavra em destaque', 'accent', set), toggle('Contorno nas letras', '', opts.outline, (v) => set('outline', v), 'contorno'), toggle('Sombra', '', opts.shadow, (v) => set('shadow', v), 'sombra'));
    }
    out.push(toggle('Logo da Conviva no vídeo', vertical() ? 'No alto, onde o Instagram não cobre' : 'No canto de cima, à direita', opts.logo, (v) => set('logo', v), 'logo'));
    return out;
  };
  openSheet({
    cut: true, wide: true,
    title: () => job.video.name,
    sub: () => job.video.error || job.video.stage || (job.info ? `${clock(job.info.duration)}, ${sizeText(job.video.size)}` : 'Lendo o vídeo…'),
    progress: () => (job.video.file || job.video.error ? null : job.video.pct),
    body: () => {
      const goal = job.sound ? [h('h2', { text: 'O que você quer?' }), choices('Objetivo', [['cortes', 'Fazer cortes', 'com o som da mesa'], ['inteiro', 'Vídeo inteiro', 'só com o som da mesa']], opts.goal, (v) => set('goal', v), { cols: 2 })] : [];
      if (opts.goal === 'inteiro') return [soundBox(), ...goal];
      return [soundBox(), h('div', { class: 'cutbody' }, lookBox(), h('div', {}, ...goal, ...cutOptions()))];
    },
    action: () => ({
      label: opts.goal === 'inteiro' ? 'Gerar vídeo com o som da mesa' : `Gerar ${opts.n} ${opts.n > 1 ? 'cortes' : 'corte'}`,
      disabled: !!job.video.error || !!job.sound?.error,
      run: () => { closeSheet(); start(); },
    }),
    onClose: () => { if (!run) queueMicrotask(() => { if (!run && job && !sheetView()) showWaiting(); }); },
  });
}

/** Fechou o pop-up sem gerar: o vídeo continua aqui (e chegando do Drive, se for o caso). */
function showWaiting() {
  $('cutHome').hidden = true; $('cutWork').hidden = false;
  box(h('div', { class: 'work' }, h('h2', { text: job.video.name }), h('p', { text: 'O vídeo continua guardado aqui, esperando você escolher.' }),
    h('div', { class: 'acts' }, h('button', { type: 'button', class: 'btn go', text: 'Escolher opções', onclick: ask }), h('button', { type: 'button', class: 'btn', text: 'Outro vídeo', onclick: leave }))));
}

// ---------- Geração ----------

function clearRun() {
  if (!run) return;
  run.stopped = true;
  run.tr?.close();
  for (const u of run.urls) URL.revokeObjectURL(u);
  run = null;
}

function stop() {
  if (!run?.busy) return;
  run.stopped = true;
  run.reject?.(new Error('Cancelado.'));
  run.tr?.close();
  engine.cancel();
}

const box = (...c) => $('cutWork').replaceChildren(...c.flat().filter(Boolean));

function showStep(title, detail, f) {
  if (!run || run.stopped) return;
  const bar = h('i'); bar.style.width = `${Math.round((f || 0) * 100)}%`;
  const s = $('stepText');
  if (s && s.dataset.t === title) { s.textContent = detail; $('stepBar').firstChild.replaceWith(bar); return; }
  box(h('div', { class: 'work' }, h('div', { class: 'line' }, h('div', {}, h('h2', { text: title }), h('small', { id: 'stepText', 'data-t': title, role: 'status', text: detail })), h('button', { type: 'button', class: 'btn', text: 'Cancelar', onclick: stop })), h('div', { class: 'bar', id: 'stepBar' }, bar)));
}

function showFailure(msg) {
  box(h('div', { class: 'work' }, h('h2', { text: run?.stopped ? 'Cancelado' : 'Não deu certo' }), h('p', { class: run?.stopped ? '' : 'err', text: run?.stopped ? 'Nada foi gerado.' : msg }),
    h('div', { class: 'acts' }, h('button', { type: 'button', class: 'btn go', text: 'Tentar de novo', onclick: ask }), h('button', { type: 'button', class: 'btn', text: 'Escolher outro vídeo', onclick: leave }))));
}

const alive = (r) => { if (r !== run || r.stopped) throw new Error('Cancelado.'); };

async function start() {
  const j = job;
  clearRun();
  const r = { busy: true, stopped: false, urls: [], cuts: [], o: { ...opts }, vertical: vertical() };
  run = r;
  $('cutHome').hidden = true; $('cutWork').hidden = false;
  scrollTo(0, 0);
  try {
    const arriving = [j.video, j.sound].filter((s) => s && !s.file);
    if (arriving.length) {
      const show = () => { const s = [j.video, j.sound].find((x) => x && !x.file); if (s) showStep('Trazendo do Drive', s.stage || 'Abrindo o link…', s.pct); };
      r.onArrive = show; show();
      await Promise.race([Promise.all([j.video.ready, j.sound?.ready]), new Promise((_, no) => { r.reject = no; })]);
      r.onArrive = null;
    }
    alive(r);
    showStep('Preparando', 'Lendo o vídeo…', 0.02);
    j.info ||= await probeMedia(engine, j.video.file);
    if (!j.info.hasVideo) throw new Error('Este arquivo não tem imagem. Escolha um vídeo.');
    const dur = j.info.duration;
    alive(r);
    if (j.info.hasAudio && !j.pcm) j.pcm = await extractPcm(engine, j.video.file, { duration: dur, onProgress: (f) => showStep('Preparando', 'Ouvindo o vídeo…', 0.05 + 0.3 * f) });
    alive(r);
    if (j.sound && !j.sync) {
      if (!j.pcm) throw new Error('O vídeo não tem som nenhum, então não consigo achar onde o áudio da mesa entra.');
      const si = await probeMedia(engine, j.sound.file);
      if (!si.hasAudio) throw new Error('O arquivo do áudio da mesa não tem som.');
      const good = await extractPcm(engine, j.sound.file, { duration: si.duration, onProgress: (f) => showStep('Preparando', 'Ouvindo o áudio da mesa…', 0.35 + 0.25 * f) });
      alive(r);
      j.sync = { ...await runSync(good, j.pcm, { onProgress: (f) => showStep('Preparando', 'Encaixando o som da mesa no vídeo…', 0.6 + 0.35 * f) }), soundDuration: si.duration };
      alive(r);
      if (j.sync.confidence !== 'alta') await checkSync(r, j);
    }
    alive(r);
    if (r.o.goal === 'inteiro' && j.sound) await makeWhole(r, j); else await makeCuts(r, j);
  } catch (err) {
    if (r !== run) return;
    if (r.cuts.length) renderCuts(); else showFailure(firstLine(err));
  } finally {
    r.busy = false;
    r.tr?.close();
    if (r === run && r.cuts.length) renderCuts();
  }
}

/** Na dúvida sobre o encaixe, a pessoa confere uma prévia antes de gerar tudo. */
async function checkSync(r, j) {
  const base = j.sync.offsetSec;
  let ms = 0;
  let url = null;
  const make = async () => {
    showStep('Conferindo o som', 'Gerando uma prévia curta…', 0.5);
    const dur = j.info.duration;
    const mid = Math.max(0, Math.min(dur - CHECK_SEC, (j.sync.coverStart + j.sync.coverEnd) / 2 - CHECK_SEC / 2));
    const bytes = await exportTake(engine, j.video.file, j.sound.file, { start: mid, end: Math.min(dur, mid + CHECK_SEC), reencode: true }, j.sync, { canCopyVideo: false });
    alive(r);
    url = URL.createObjectURL(new Blob([bytes], { type: 'video/mp4' })); r.urls.push(url);
  };
  await make();
  await new Promise((ok, no) => {
    r.reject = no;
    const draw = () => {
      const adjust = async (d) => { ms += d; j.sync.offsetSec = base + ms / 1000; try { await make(); draw(); } catch (e) { no(e); } };
      const step = (d, t) => h('button', { type: 'button', class: 'btn', text: t, onclick: () => adjust(d) });
      box(h('div', { class: 'work' }, h('h2', { text: 'O som está junto com a boca?' }), h('p', { text: 'Não tive certeza do encaixe. Assista a este trecho antes de continuar.' }),
        h('video', { src: url, controls: true, playsinline: true }),
        h('div', { class: 'acts' }, step(-100, 'Atrasar o som'), step(100, 'Adiantar o som'), h('span', { class: 'hint', text: ms ? `Ajuste: ${ms} ms` : '' })),
        h('div', { class: 'acts' }, h('button', { type: 'button', class: 'btn go', text: 'Está junto, continuar', onclick: () => ok() }), h('button', { type: 'button', class: 'btn', text: 'Cancelar', onclick: stop }))));
    };
    draw();
  }).catch((e) => { j.sync = null; throw e; });
}

async function makeWhole(r, j) {
  if (j.video.size > MAX_WHOLE) throw new Error('Este vídeo é grande demais para sair inteiro por aqui (limite de 1,5 GB). Fazer cortes funciona normalmente.');
  const bytes = await exportTake(engine, j.video.file, j.sound.file, { start: 0, end: j.info.duration, reencode: false }, j.sync, {
    canCopyVideo: canCopyFor(j.info), onProgress: (f) => showStep('Colocando o som da mesa', `${Math.round(f * 100)}%`, f),
  });
  alive(r);
  const url = URL.createObjectURL(new Blob([bytes], { type: 'video/mp4' })); r.urls.push(url);
  box(h('div', { class: 'work' }, h('h2', { text: 'Pronto, com o som da mesa' }), h('small', { text: `${clock(j.info.duration)}, ${sizeText(bytes.length)}` }), h('video', { src: url, controls: true, playsinline: true }),
    h('div', { class: 'acts' }, h('a', { class: 'btn go', href: url, download: `${baseName(j.video.name)} (som da mesa).mp4`, text: 'Baixar vídeo' }), h('button', { type: 'button', class: 'btn', text: 'Fazer cortes', onclick: () => { opts.goal = 'cortes'; ask(); } }), h('button', { type: 'button', class: 'btn', text: 'Outro vídeo', onclick: leave }))));
}

const covers = (sync, c) => sync && c.end > sync.coverStart && c.start < sync.coverEnd;

async function makeCuts(r, j) {
  showStep('Preparando', 'Escolhendo os melhores trechos…', 0.97);
  await new Promise((ok) => setTimeout(ok)); // deixa a tela atualizar antes da conta
  j.pauses ||= j.pcm ? detectPauses(j.pcm, 8000) : [];
  const [min, max] = LENGTHS[r.o.len];
  r.limits = { min, max };
  r.cuts = pickCuts(j.info.duration, { n: r.o.n, min, max, pauses: j.pauses, pcm: j.pcm }).map((c) => ({ ...c, state: 'wait', files: {} }));
  if (!r.cuts.length) throw new Error('Não achei trechos neste vídeo.');
  renderCuts();
  await processCuts(r, j, r.cuts);
}

/** Transcreve um corte enquanto o anterior é gerado: são motores diferentes. */
async function processCuts(r, j, cuts) {
  let heard = Promise.resolve();
  for (const c of cuts) {
    const mine = r.o.caption === 'sem' ? Promise.resolve() : heard.then(() => hear(r, j, c));
    heard = mine.catch(() => {});
    c.heard = mine;
    mine.catch(() => {});
  }
  for (const c of cuts) {
    try { await c.heard; } catch (err) {
      if (r.stopped) throw err;
      console.warn('Legenda:', err);
      c.note = 'Não consegui ouvir a fala deste corte. Ele saiu sem legenda.';
    }
    alive(r);
    try { await render(r, j, c); } catch (err) {
      if (r.stopped) throw err;
      c.state = 'error'; c.error = firstLine(err);
    }
    renderCuts();
  }
}

async function transcriber(r) {
  r.trReady ||= (async () => {
    r.tr = createTranscriber({ onProgress: (f, file) => { if (/onnx/.test(file || '')) { r.model = f; renderCuts(); } } });
    await r.tr.load();
    r.model = null;
    alive(r);
  })();
  return r.trReady;
}

async function hear(r, j, c) {
  alive(r);
  c.hearing = true; renderCuts();
  try {
    const useSound = j.sound && covers(j.sync, c);
    const src = useSound ? j.sound.file : j.video.file;
    if (!useSound && !j.info.hasAudio) return;
    const rate = useSound ? j.sync.rate : 1;
    const offset = useSound ? j.sync.offsetSec : 0;
    // Ouve um pouco além do fim, para poder terminar numa frase completa.
    const after = Math.min(j.info.duration, c.end + 8, ...r.cuts.filter((o) => o !== c && o.start >= c.end - 0.5).map((o) => o.start));
    const from = Math.max(0, offset + rate * c.start);
    const len = offset + rate * after - from;
    if (len < 0.5) return;
    const pcm = await extractPcm(engine, src, { duration: len, start: from, len, sr: SAMPLE_RATE });
    alive(r);
    await transcriber(r);
    const words = await transcribeAudio(pcm, { asrPiece: (a) => r.tr.run(a), shouldStop: () => r.stopped });
    alive(r);
    const onVideo = toVideoTimeline(words, { offsetSec: offset, rate, windowStart: from, duration: j.info.duration });
    Object.assign(c, endOnSentence(c, onVideo, { ...r.limits, limit: after }));
    c.words = onVideo.filter((w) => w.start >= c.start - 0.05 && w.start < c.end - 0.05).map((w) => ({ text: w.text, start: Math.max(0, w.start - c.start), end: w.end - c.start }));
    c.captions = buildCaptions(c.words, { vertical: r.vertical, duration: c.end - c.start, font: r.o.font });
    c.title = firstPhrase(c.words);
  } finally { c.hearing = false; }
}

const bytesOf = async (url) => { const res = await fetch(url); if (!res.ok) throw new Error('Não consegui carregar um arquivo do sistema. Verifique a internet.'); return new Uint8Array(await res.arrayBuffer()); };

async function render(r, j, c) {
  c.state = 'doing'; c.pct = 0; renderCuts();
  r.logo ||= r.o.logo ? await bytesOf('/brand/logo-video.png') : null;
  const versions = [];
  if (r.o.caption !== 'sem' && c.captions?.length) versions.push('com');
  if (r.o.caption !== 'com' || !versions.length) versions.push('sem');
  if (versions.includes('com')) r.font ||= await bytesOf(fontUrl(r.o.font));
  if (r.o.caption !== 'sem' && !c.captions?.length && !c.note) c.note = 'Sem fala neste trecho: saiu sem legenda.';
  for (const [i, v] of versions.entries()) {
    const bytes = await exportCut(engine, j.video.file, covers(j.sync, c) ? j.sound?.file : null, c, {
      sync: j.sync, vertical: r.vertical, frame: r.o.frame, info: j.info, logo: r.logo, font: r.font,
      assText: v === 'com' ? toAss(c.captions, { vertical: r.vertical, look: r.o }) : null,
      onProgress: (f) => { c.pct = (i + f) / versions.length; tickCut(c); },
    });
    alive(r);
    if (c.files[v]) URL.revokeObjectURL(c.files[v].url);
    const blob = new Blob([bytes], { type: 'video/mp4' });
    c.files[v] = { blob, url: URL.createObjectURL(blob) };
    r.urls.push(c.files[v].url);
  }
  c.state = 'done';
}

// ---------- Resultado ----------

function cutName(c, v) {
  const n = String(run.cuts.indexOf(c) + 1).padStart(2, '0');
  const t = slugify(c.title || '');
  return `${baseName(job.video.name)} - corte ${n}${t ? ` - ${t}` : ''}${run.o.caption === 'duas' ? (v === 'com' ? ' (com legenda)' : ' (sem legenda)') : ''}.mp4`;
}

function stateText(c) {
  if (run.stopped) return 'Cancelado';
  if (c.state === 'doing') return `Gerando… ${Math.round((c.pct || 0) * 100)}%`;
  if (c.hearing && run.model != null) return `Baixando o motor de legenda, só na primeira vez… ${Math.round(run.model * 100)}%`;
  if (c.hearing) return 'Ouvindo a fala para a legenda…';
  return 'Na fila';
}
function tickCut(c) {
  const e = c.el?.querySelector('.wait');
  if (e) { e.firstChild.textContent = stateText(c); e.querySelector('i').style.width = `${(c.pct || 0) * 100}%`; }
}

function cutCard(c, i) {
  const key = [c.state, c.hearing, run.busy, run.stopped, c.end, c.title, c.note, Object.values(c.files).map((f) => f.url)].join('|');
  if (c.el && c.key === key) { tickCut(c); return c.el; }
  c.key = key;
  const main = c.files.com || c.files.sem;
  const done = c.state === 'done';
  const b = (text, fn) => h('button', { type: 'button', class: 'btn', text, disabled: run.busy, onclick: fn });
  c.el = h('div', { class: 'cut' },
    h('div', { class: 'fr' }, done ? h('video', { src: main.url, controls: true, playsinline: true, preload: 'metadata' })
      : c.state === 'error' ? h('div', { class: 'wait err', text: c.error }) : h('div', { class: 'wait' }, stateText(c), h('div', { class: 'bar' }, h('i')))),
    h('b', { text: c.title ? `${i + 1}. ${c.title}` : `Corte ${i + 1}` }), h('small', { text: `${clock(c.end - c.start)}, começa em ${clock(c.start)}` }),
    c.note ? h('small', { text: c.note }) : null,
    h('div', { class: 'acts' }, done ? Object.entries(c.files).map(([v, f]) => h('a', { class: 'btn go full', href: f.url, download: cutName(c, v), text: run.o.caption === 'duas' && Object.keys(c.files).length > 1 ? `Baixar ${v} legenda` : 'Baixar' })) : null,
      done && c.files.com ? b('Corrigir legenda', () => editCaption(c)) : null,
      done || c.state === 'error' ? b('Outro trecho', () => redo(c, true)) : null));
  tickCut(c);
  return c.el;
}

function renderCuts() {
  if (!run?.cuts.length) return;
  const n = run.cuts.length;
  const done = run.cuts.filter((c) => c.state === 'done');
  const title = run.busy ? `Fazendo ${n > 1 ? `${n} cortes` : 'o corte'} para o ${run.vertical ? 'Instagram' : 'YouTube'}` : done.length ? `${done.length} ${done.length > 1 ? 'cortes prontos' : 'corte pronto'} para o ${run.vertical ? 'Instagram' : 'YouTube'}` : run.stopped ? 'Cancelado' : 'Não deu certo';
  const files = done.reduce((s, c) => s + Object.keys(c.files).length, 0);
  const small = run.busy ? `${done.length} de ${n} prontos. Deixe esta aba aberta.` : n < run.o.n ? `O vídeo só tinha espaço para ${n}.` : '';
  const bar = h('div', { class: 'line' }, h('div', {}, h('h2', { text: title }), h('small', { class: 'hint', role: 'status', text: small })),
    h('div', { class: 'acts' }, run.busy ? h('button', { type: 'button', class: 'btn', text: 'Cancelar', onclick: stop })
      : [h('button', { type: 'button', class: 'btn', text: 'Mudar opções', onclick: ask }), h('button', { type: 'button', class: 'btn', text: 'Outro vídeo', onclick: leave }), files > 1 ? h('button', { type: 'button', class: 'btn go', id: 'saveCuts', text: 'Baixar todos', onclick: saveAll }) : null]));
  const work = $('cutWork');
  let grid = work.querySelector('.cuts');
  if (!grid) { grid = h('div', { class: `cuts${run.vertical ? '' : ' flat'}` }); box(bar, grid); } else work.firstElementChild.replaceWith(bar);
  // Só troca o cartão que mudou: um vídeo tocando não pode parar.
  run.cuts.forEach((c, i) => { const e = cutCard(c, i); if (grid.children[i] !== e) { if (grid.children[i]) grid.children[i].replaceWith(e); else grid.append(e); } });
}

async function saveAll() {
  const list = run.cuts.flatMap((c) => Object.entries(c.files).map(([v, f]) => ({ name: cutName(c, v), ...f })));
  if (list.reduce((s, f) => s + f.blob.size, 0) > MAX_ZIP) {
    for (const f of list) { saveUrl(f.url, f.name); await new Promise((ok) => setTimeout(ok, 500)); }
    return;
  }
  const zip = makeZip(await Promise.all(list.map(async (f) => ({ name: f.name, data: new Uint8Array(await f.blob.arrayBuffer()) }))));
  const url = URL.createObjectURL(new Blob([zip], { type: 'application/zip' }));
  run.urls.push(url);
  saveUrl(url, `${baseName(job.video.name)} - cortes.zip`);
}

/** Refaz um corte só: com a legenda corrigida ou em outro trecho do vídeo. */
async function redo(c, other) {
  const r = run; const j = job;
  if (r.busy) return;
  if (other) {
    r.seen = [...(r.seen || []), { start: c.start, end: c.end }];
    const [next] = pickCuts(j.info.duration, { n: 1, ...r.limits, pauses: j.pauses, pcm: j.pcm, avoid: [...r.seen, ...r.cuts] });
    if (!next) { toast('Não sobrou outro trecho deste tamanho no vídeo.'); return; }
    Object.assign(c, next, { words: null, captions: null, title: '', note: '', error: '' });
  }
  Object.assign(c, { state: 'wait', files: {}, pct: 0 });
  r.busy = true; r.stopped = false; r.trReady = null; r.tr = null;
  renderCuts();
  try {
    if (other) await processCuts(r, j, [c]); else await render(r, j, c);
  } catch (err) {
    if (r !== run) return;
    c.state = 'error'; c.error = r.stopped ? 'Cancelado' : firstLine(err);
  } finally {
    r.busy = false; r.tr?.close();
    if (r === run) renderCuts();
  }
}

function editCaption(c) {
  const rows = c.captions.map((x) => ({ ...x }));
  openSheet({
    title: () => 'Corrigir legenda',
    sub: () => 'A palavra entre *asteriscos* sai em destaque. Deixe vazio para tirar um trecho.',
    body: () => h('div', { class: 'words' }, rows.map((x, i) => h('label', {}, clock(x.start), h('input', { type: 'text', value: x.text, 'data-key': `l${i}`, oninput: (e) => { x.text = e.target.value; } })))),
    action: () => ({ label: 'Refazer com esta legenda', run: () => { c.captions = rows.filter((x) => x.text.replace(/\*/g, '').trim()); closeSheet(); redo(c, false); } }),
  });
}

// ---------- Início ----------

bindHand($('cortar'), onFiles);
$('cutForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const v = $('cutVideoUrl'); const a = $('cutAudioUrl');
  if (!v.value.trim()) { if (a.value.trim()) toast('Falta o link do vídeo.'); v.focus(); return; }
  begin({ url: v.value.trim() }, a.value.trim() ? { url: a.value.trim() } : null);
  v.value = ''; a.value = '';
});
window.addEventListener('beforeunload', (e) => { if (run?.busy) e.preventDefault(); });
