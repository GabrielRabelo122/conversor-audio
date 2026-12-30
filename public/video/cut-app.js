// Aba "Cortar vídeo": recebe o vídeo (e o áudio da mesa), pergunta no pop-up e gera os cortes prontos para postar.
import { Engine } from './engine.js';
import { Native } from './native.js';
import { probeMedia, runSync, listen, isSlow, exportCut, exportWhole } from './pipeline.js';
import { detectPauses, pickCuts, endOnSentence } from './planner-cuts.js';
import { firstPhrase, slugify, toVideoTimeline } from './transcript.js';
import { transcribeAudio, listenEnd, SAMPLE_RATE } from './transcribe-core.js';
import { createTranscriber } from './transcribe-client.js';
import { buildCaptions, drawCaption, cleanLook, styleLook, fontUrl, fontFamily, logoSpot, LOGO_SIZES, FONTS, MARKS, STYLES, COLORS } from './captions.js';
import { fetchDriveFile } from './drive-link.js';
import { makeZip } from './zip.js';
import { getModel, modelProgress, onModel } from './model-store.js';
import { remember, recall } from '/history.js';
import { savedRun, saveRun, forgetRun, sameFile, isDone } from './resume.js';
import { h, choices, toggle, openSheet, closeSheet, refreshSheet, tickSheet, sheetView, bindHand, toast, isVideoFile, sizeText, saveUrl } from '/ui.js';

const $ = (id) => document.getElementById(id);
const STORE = 'comunicacao-conviva:cortes:2';
const LENGTHS = { curto: [15, 30, 'Até 30 s'], medio: [30, 60, '30 a 60 s'], longo: [60, 180, '1 a 3 min'] };
const MAX_ZIP = 7e8;
const CHECK_SEC = 12; // prévia para conferir o som

const opts = {
  goal: 'cortes', dest: 'instagram', n: 5, len: 'medio', caption: 'com', logo: true, logoX: 1, logoY: 0, logoSize: 'm', frame: 0.5,
  ...(() => { try { return JSON.parse(localStorage.getItem(STORE)) || {}; } catch { return {}; } })(),
};
Object.assign(opts, cleanLook(opts));
if (!LENGTHS[opts.len]) opts.len = 'medio';
const save = () => { try { localStorage.setItem(STORE, JSON.stringify({ ...opts, goal: 'cortes', frame: 0.5 })); } catch { /* modo privado */ } };

const engine = new Engine({ onStatus: () => {} });
const native = new Native();
let job = null;      // { video, sound } em preparo ou prontos
let run = null;      // geração em andamento ou terminada
const vertical = () => opts.dest === 'instagram';

const clock = (s) => { const t = Math.max(0, Math.round(s)); const hh = Math.floor(t / 3600); const mm = Math.floor((t % 3600) / 60); return `${hh ? `${hh}:${String(mm).padStart(2, '0')}` : mm}:${String(t % 60).padStart(2, '0')}`; };
const baseName = (s) => s.replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N} ._-]+/gu, ' ').replace(/\s+/g, ' ').trim() || 'video';
const firstLine = (err) => String(err?.message || err).split('\n')[0];

// ---------- Entrada ----------

/** Um arquivo do aparelho ou um link. ready resolve com o File; falhas ficam em error. */
function makeSource({ file, url }) {
  const s = { file: file || null, link: url || null, name: file?.name || 'Arquivo do Google Drive', size: file?.size || 0, stage: '', pct: file ? 1 : 0, error: '', ctl: new AbortController() };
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

function begin(video, sound, resume) {
  if (run?.busy) { toast('Espere terminar ou cancele antes de colocar outro vídeo.'); return; }
  toast('');
  // O mesmo vídeo de uma vez que parou no meio: continua sem perguntar de novo.
  const half = savedRun();
  if (!resume && sameFile(half?.video, video.file)) {
    if (half.sound && !sameFile(half.sound, sound?.file)) { toast(`Para continuar, escolha o vídeo junto com o áudio da mesa: ${half.sound.name}. Para começar do zero, toque em Descartar.`); return; }
    resume = half;
  }
  leave();
  job = { video: makeSource(video), sound: sound ? makeSource(sound) : null };
  opts.goal = 'cortes'; opts.frame = 0.5;
  if (resume) { start(resume); return; }
  const mine = job;
  loadInfo(job).then(() => prepare(job)).then(async () => { if (opts.caption !== 'sem' && await voiceStored() && job === mine && sheetView()?.cut) openVoice(); }).catch(() => {});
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

/**
 * Escuta e encaixa o som já enquanto a pessoa escolhe as opções: quando ela manda gerar, boa parte está pronta.
 * Pode ser chamada de novo a qualquer momento; o que já foi feito não se repete.
 */
function prepare(j) {
  if (!j) return Promise.resolve();
  const sound = j.sound;
  if (j.prep && j.prep.sound === sound) return j.prep.done;
  const p = { sound, a: 0, b: 0, c: 0 };
  j.prep = p;
  const told = () => { if (j.prep === p) j.onPrep?.(p); };
  p.done = (async () => {
    const f = await j.video.ready;
    j.info ||= await probeMedia(engine, f);
    if (!j.info.hasVideo) throw new Error('Este arquivo não tem imagem. Escolha um vídeo.');
    const dur = j.info.duration;
    const camera = async () => { if (j.info.hasAudio) j.pcm ||= await listen(native, engine, f, { len: dur, onProgress: (x) => { p.a = x; told(); } }); };
    const table = async () => {
      if (!sound) return null;
      const file = await sound.ready;
      const info = await probeMedia(engine, file);
      if (!info.hasAudio) throw new Error('O arquivo do áudio da mesa não tem som.');
      return { info, pcm: await listen(native, engine, file, { len: info.duration, onProgress: (x) => { p.b = x; told(); } }) };
    };
    const [, good] = await Promise.all([camera(), table()]);
    if (!good || j.sound !== sound) return;
    if (!j.pcm) throw new Error('O vídeo não tem som nenhum, então não consigo achar onde o áudio da mesa entra.');
    j.sync = { ...await runSync(good.pcm, j.pcm, { onProgress: (x) => { p.c = x; told(); } }), soundDuration: good.info.duration };
    if (j === job && sheetView()?.cut) refreshSheet();
  })();
  p.done.catch(() => { if (j.prep === p) j.prep = null; });
  return p.done;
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
  if (job) native.cancel();
  closeVoice();
  dropSource(job?.video); dropSource(job?.sound);
  job = null;
  clearRun();
  $('cutWork').hidden = true; $('cutHome').hidden = false;
  offerResume();
}

/** Na tela inicial da aba: os cortes que pararam no meio. */
function offerResume() {
  const half = savedRun();
  const e = $('resume');
  e.hidden = !half;
  if (!half) return;
  const done = half.cuts.filter(isDone).length;
  const links = half.video.link && (!half.sound || half.sound.link);
  const go = links ? () => begin({ url: half.video.link }, half.sound && { url: half.sound.link }, half) : () => $('cutInput').click();
  e.replaceChildren(h('h2', { text: `Parou no meio: ${done} de ${half.cuts.length} cortes prontos` }),
    h('p', { text: links ? half.video.name : `Escolha de novo ${half.sound ? `o vídeo ${half.video.name} junto com o áudio ${half.sound.name}` : `o vídeo ${half.video.name}`} para fazer só o que faltou.` }),
    h('div', { class: 'acts' }, h('button', { type: 'button', class: 'btn go', text: links ? 'Continuar' : 'Escolher e continuar', onclick: go }),
      h('button', { type: 'button', class: 'btn', text: 'Descartar', onclick: () => { forgetRun(); offerResume(); } })));
}
let latest = null; // só a geração mais nova grava o andamento
const keep = (r, j) => { if (r === latest && r.cuts.length) saveRun(r, j); };

// ---------- Pop-up ----------

let addingSound = false;

function setSound(src) { dropSource(job.sound); job.sound = src && makeSource(src); job.sync = null; addingSound = false; if (!src) opts.goal = 'cortes'; refreshSheet(); prepare(job).catch(() => {}); }

function soundBox() {
  const s = job.sound;
  if (s) return h('div', { class: 'som' }, h('div', {}, h('span', {}, h('b', { text: s.name }), h('small', { class: s.error ? 'err' : '', text: s.error || s.stage || (!job.sync ? 'Encaixando no vídeo enquanto você escolhe…' : job.sync.confidence === 'alta' ? 'Encaixado no vídeo' : 'Encaixado, mas você vai conferir um trecho') })), h('button', { type: 'button', class: 'btn', 'data-key': 'tirar', text: 'Tirar', onclick: () => setSound(null) })));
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
  const video = job.video.url ? h('video', { src: job.video.url, muted: true, playsinline: true, preload: 'metadata', 'aria-hidden': 'true' }) : null;
  const wide = job.info && job.info.width / job.info.height > 9 / 16 + 0.01;
  if (video) {
    video.muted = true;
    video.addEventListener('loadedmetadata', () => { video.currentTime = Math.min(video.duration * 0.4 || 0, 1200); });
    video.style.objectPosition = `${opts.frame * 100}% 50%`;
  }
  const logo = opts.logo ? h('img', { src: '/brand/logo-video.png', alt: '' }) : null;
  if (logo) { placeLogo(logo, v); dragLogo(logo, v); }
  const cap = opts.caption !== 'sem' ? captionPreview(v) : null;
  return h('div', { class: `look${v ? '' : ' flat'}` }, h('div', { class: `screen${v ? '' : ' flat'}`, id: 'preview' }, video, logo, cap),
    logo ? h('small', { class: 'tip', text: 'Arraste o logo para onde quiser' }) : null,
    v && wide ? h('label', {}, 'Arraste para enquadrar quem fala', h('input', { type: 'range', id: 'frame', min: 0, max: 100, value: Math.round(opts.frame * 100), 'data-key': 'quadro', oninput: (e) => { opts.frame = e.target.value / 100; if (video) video.style.objectPosition = `${e.target.value}% 50%`; } })) : null);
}

function placeLogo(img, v) {
  const s = logoSpot(v, opts);
  for (const k of ['left', 'top', 'width']) img.style[k] = `${s[k] * 100}%`;
}

/** Leva o logo com o dedo ou o mouse, sempre dentro da área que aparece no vídeo publicado. */
function dragLogo(img, v) {
  img.draggable = false;
  img.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    img.setPointerCapture(e.pointerId);
    const screen = img.parentElement.getBoundingClientRect();
    const own = img.getBoundingClientRect();
    const grab = [e.clientX - own.left, e.clientY - own.top];
    // Quanto do quadro cada ponta da área representa.
    const [a, b] = [logoSpot(v, { ...opts, logoX: 0, logoY: 0 }), logoSpot(v, { ...opts, logoX: 1, logoY: 1 })];
    const unit = (x) => Math.round(Math.max(0, Math.min(1, x)) * 1000) / 1000;
    const move = (ev) => {
      opts.logoX = unit(((ev.clientX - grab[0] - screen.left) / screen.width - a.left) / (b.left - a.left));
      opts.logoY = unit(((ev.clientY - grab[1] - screen.top) / screen.height - a.top) / (b.top - a.top));
      placeLogo(img, v);
    };
    const end = () => { img.removeEventListener('pointermove', move); save(); refreshSheet(); };
    img.addEventListener('pointermove', move);
    img.addEventListener('lostpointercapture', end, { once: true });
  });
}

const PLACES = [['0,0', 'Alto, esquerda'], ['0.5,0', 'Alto, meio'], ['1,0', 'Alto, direita'], ['0,1', 'Baixo, esquerda'], ['0.5,1', 'Baixo, meio'], ['1,1', 'Baixo, direita']];

/** Posição e tamanho do logo, para quem prefere tocar num botão. */
function logoOptions(set) {
  const place = choices('Posição do logo', PLACES, `${opts.logoX},${opts.logoY}`, (k) => { [opts.logoX, opts.logoY] = k.split(',').map(Number); save(); refreshSheet(); }, { key: 'posicao' });
  return [h('h3', { text: 'Onde fica o logo' }), place,
    h('h3', { text: 'Tamanho do logo' }), choices('Tamanho do logo', Object.entries(LOGO_SIZES).map(([k, [name]]) => [k, name]), opts.logoSize, (k) => set('logoSize', k))];
}

const SAMPLE = { start: 0, end: 3, text: 'A *graça* de Deus é para você' };

/** Amostra da legenda, com o mesmo desenho que vai para o vídeo. */
function captionPreview(v) {
  const c = h('canvas', { class: 'cap', width: v ? 540 : 960, height: v ? 960 : 540, 'data-look': JSON.stringify(cleanLook(opts)) });
  const look = cleanLook(opts);
  const moving = (look.mark === 'falada' || look.mark === 'caixa') && !matchMedia('(prefers-reduced-motion: reduce)').matches;
  const t0 = performance.now();
  const draw = () => {
    const ctx = c.getContext('2d');
    ctx.setTransform(0.5, 0, 0, 0.5, 0, 0);
    ctx.clearRect(0, 0, 1920, 1920);
    drawCaption(ctx, SAMPLE, moving ? ((performance.now() - t0) / 1000) % 3 : 0.7, { vertical: v, look, still: true });
    c.dataset.drawn = '1';
  };
  document.fonts.load(`20px "${fontFamily(look.font)}"`).finally(() => {
    draw();
    if (moving) { const id = setInterval(() => (c.isConnected ? draw() : clearInterval(id)), 120); }
  });
  return c;
}

/** Botão de estilo pronto, com a amostra desenhada. */
function styleThumb(key) {
  const c = h('canvas', { width: 300, height: 110, 'aria-hidden': 'true' });
  const look = styleLook(key);
  document.fonts.load(`20px "${fontFamily(look.font)}"`).finally(() => {
    const ctx = c.getContext('2d');
    ctx.setTransform(0.48, 0, 0, 0.48, 150 - 540 * 0.48, 55 - 1330 * 0.48);
    drawCaption(ctx, { start: 0, end: 3, text: 'Deus é *bom*' }, 2.9, { vertical: true, look, still: true });
  });
  return c;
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
  let tuning = false;
  addingSound = false;
  const cutOptions = () => {
    const long = job.info?.duration;
    const out = [
      h('h2', { text: 'Para onde vão os cortes?' }),
      choices('Destino', [['instagram', 'Instagram', 'em pé, 9:16', h('span', { class: 'shape' })], ['youtube', 'YouTube', 'deitado, 16:9', h('span', { class: 'shape flat' })]], opts.dest, (v) => set('dest', v), { cols: 2 }),
      toggle('Logo da Conviva no vídeo', 'Escolha o lugar e o tamanho', opts.logo, (v) => set('logo', v), 'logo'),
      ...(opts.logo ? logoOptions(set) : []),
      h('h2', { text: 'Quantos cortes você quer?' }),
      h('div', { class: 'count' }, h('button', { type: 'button', 'aria-label': 'Menos um', 'data-key': 'menos', text: '−', onclick: () => set('n', Math.max(1, opts.n - 1)) }), h('output', { id: 'cutCount', text: opts.n }),
        h('button', { type: 'button', 'aria-label': 'Mais um', 'data-key': 'mais', text: '+', onclick: () => set('n', Math.min(20, opts.n + 1)) }), long ? h('span', { text: `de um vídeo de ${clock(long)}` }) : null),
      h('h3', { text: 'Duração de cada um' }), choices('Duração', Object.entries(LENGTHS).map(([k, v]) => [k, v[2]]), opts.len, (v) => set('len', v)),
      h('h2', { text: 'Com legenda?' }), choices('Legenda', [['com', 'Com legenda'], ['sem', 'Sem legenda'], ['duas', 'As duas versões']], opts.caption, (v) => set('caption', v)),
    ];
    if (opts.caption !== 'sem') {
      const now = JSON.stringify(cleanLook(opts));
      const style = Object.keys(STYLES).find((k) => JSON.stringify(styleLook(k)) === now);
      const ready = choices('Estilo da legenda', Object.entries(STYLES).map(([k, [name]]) => [k, name, null, styleThumb(k)]), style, (k) => { Object.assign(opts, styleLook(k)); save(); refreshSheet(); }, { key: 'estilo' });
      ready.classList.add('styles');
      const fonts = choices('Letra', Object.entries(FONTS).map(([k, f]) => [k, f.label]), opts.font, (v) => set('font', v), { cols: 5, key: 'letra' });
      fonts.classList.add('fonts');
      [...fonts.children].forEach((b, i) => b.classList.add(`f-${Object.keys(FONTS)[i]}`));
      out.push(h('h3', { text: 'Estilo da legenda' }), ready,
        h('details', { class: 'tune', open: tuning, ontoggle: (e) => { tuning = e.target.open; } }, h('summary', { 'data-key': 'ajustar', text: style ? 'Mudar letra, cor e destaque' : 'Do seu jeito: letra, cor e destaque' }),
          h('h3', { text: 'O que fica em destaque?' }), choices('Destaque', Object.entries(MARKS), opts.mark, (v) => set('mark', v), { cols: 4 }),
          swatches('Cor do texto', 'color', set), opts.mark !== 'nada' ? swatches(opts.mark === 'caixa' ? 'Cor da caixa' : 'Cor do destaque', 'accent', set) : null,
          h('h3', { text: 'Letra' }), fonts,
          toggle('Contorno nas letras', '', opts.outline, (v) => set('outline', v), 'contorno'), toggle('Sombra', '', opts.shadow, (v) => set('shadow', v), 'sombra'),
          toggle('Faixa escura atrás', '', opts.band, (v) => set('band', v), 'faixa'), toggle('Tudo em maiúsculas', '', opts.upper, (v) => set('upper', v), 'maiusculas'), toggle('Letra maior', '', opts.big, (v) => set('big', v), 'maior')));
    }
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
  for (const u of run.urls) URL.revokeObjectURL(u);
  run = null;
}

function stop() {
  if (!run?.busy) return;
  run.stopped = true;
  run.reject?.(new Error('Cancelado.'));
  closeVoice();
  if (job) { job.prep = null; job.onPrep = null; }
  native.cancel();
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

async function start(half) {
  const j = job;
  clearRun();
  const o = half ? half.o : { ...opts };
  const r = { busy: true, stopped: false, urls: [], cuts: [], o, vertical: o.dest === 'instagram', mute: half?.mute, resumed: !!half, seen: half?.seen };
  run = r;
  latest = r;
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
    if (half && !(sameFile(half.video, j.video.file) && (!half.sound || sameFile(half.sound, j.sound?.file)))) throw new Error('O arquivo mudou desde a última vez. Descarte e comece de novo.');
    // Enquanto o som é encaixado, o motor de legenda já vai carregando.
    if (r.o.caption !== 'sem' && r.o.goal !== 'inteiro' && (j.info?.hasAudio || j.sound)) openVoice();
    const show = (p) => showStep('Preparando', p.c ? 'Encaixando o som da mesa no vídeo…' : 'Ouvindo o som…', p.sound ? p.a * 0.35 + p.b * 0.35 + p.c * 0.3 : p.a);
    const ready = prepare(j);
    j.onPrep = show;
    show(j.prep || { a: 1 });
    await Promise.race([ready, new Promise((_, no) => { r.reject = no; })]);
    j.onPrep = null;
    alive(r);
    if (half?.sync) j.sync = { ...half.sync, checked: true }; // o encaixe conferido (e ajustado) da outra vez
    if (j.sound && j.sync.confidence !== 'alta' && !j.sync.checked) { await checkSync(r, j); j.sync.checked = true; }
    alive(r);
    if (r.o.goal === 'inteiro' && j.sound) await makeWhole(r, j); else await makeCuts(r, j, half);
  } catch (err) {
    if (r !== run) return;
    if (!r.stopped) console.warn('Geração:', err);
    if (r.cuts.length) renderCuts(); else showFailure(firstLine(err));
  } finally {
    r.busy = false;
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
    const part = { start: mid, end: Math.min(dur, mid + CHECK_SEC) };
    const [bytes] = await exportCut(native, engine, j.video.file, part, { versions: [{ captions: null }], sound: await soundOf(j, part), vertical: false, info: { ...j.info, width: 640, height: 360 } });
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
  const file = await exportWhole(native, engine, j.video.file, j.sound.file, j.info, j.sync, { onProgress: (f) => showStep('Colocando o som da mesa', `${Math.round(f * 100)}%`, f) });
  alive(r);
  const url = URL.createObjectURL(file); r.urls.push(url);
  const name = `${baseName(j.video.name)} (som da mesa).mp4`;
  remember(file, name, { kind: 'conversao' });
  box(h('div', { class: 'work' }, h('h2', { text: 'Pronto, com o som da mesa' }), h('small', { text: `${clock(j.info.duration)}, ${sizeText(file.size)}` }), h('video', { src: url, controls: true, playsinline: true }),
    h('div', { class: 'acts' }, h('a', { class: 'btn go', href: url, download: name, text: 'Baixar vídeo' }), h('button', { type: 'button', class: 'btn', text: 'Fazer cortes', onclick: () => { opts.goal = 'cortes'; ask(); } }), h('button', { type: 'button', class: 'btn', text: 'Outro vídeo', onclick: leave }))));
}

/** Som de um trecho, pronto para o vídeo: da mesa, quando ela cobre o trecho, ou da câmera. */
function soundOf(j, c) {
  const len = c.end - c.start;
  const wants = { sr: 48000, channels: 2 };
  if (j.sound && covers(j.sync, c)) {
    const rate = j.sync.rate || 1;
    return listen(native, engine, j.sound.file, { ...wants, start: j.sync.offsetSec + rate * c.start, len: rate * len, sr: 48000 / rate });
  }
  return j.info.hasAudio ? listen(native, engine, j.video.file, { ...wants, start: c.start, len }) : null;
}

const covers = (sync, c) => sync && c.end > sync.coverStart && c.start < sync.coverEnd;

async function makeCuts(r, j, half) {
  showStep('Preparando', 'Escolhendo os melhores trechos…', 0.97);
  await new Promise((ok) => setTimeout(ok)); // deixa a tela atualizar antes da conta
  j.pauses ||= j.pcm ? detectPauses(j.pcm, 8000) : [];
  const [min, max] = LENGTHS[r.o.len];
  r.limits = { min, max };
  const picked = half ? half.cuts : pickCuts(j.info.duration, { n: r.o.n, min, max, pauses: j.pauses, pcm: j.pcm });
  r.cuts = picked.map((c) => ({ ...c, state: 'wait', files: {} }));
  if (!r.cuts.length) throw new Error('Não achei trechos neste vídeo.');
  if (half) for (const c of r.cuts.filter(isDone)) await restore(r, c);
  alive(r);
  keep(r, j);
  renderCuts();
  await processCuts(r, j, r.cuts.filter((c) => c.state !== 'done'));
}

/** Traz de volta um corte pronto. Se ele já saiu dos últimos arquivos, é feito de novo. */
async function restore(r, c) {
  const blobs = await Promise.all(c.versions.map((v) => recall(c.kept[v])));
  if (!blobs.every(Boolean)) return;
  c.versions.forEach((v, i) => { c.files[v] = { blob: blobs[i], url: URL.createObjectURL(blobs[i]) }; r.urls.push(c.files[v].url); });
  c.state = 'done';
}

/** Transcreve um corte enquanto o anterior é gerado: são motores diferentes. */
async function processCuts(r, j, cuts) {
  let heard = Promise.resolve();
  for (const c of cuts) {
    const mine = r.o.caption === 'sem' || c.captions ? Promise.resolve() : heard.then(() => hear(r, j, c));
    heard = mine.catch(() => {});
    c.heard = mine;
    mine.catch(() => {});
  }
  const left = [...cuts];
  const lane = async () => {
    for (let c = left.shift(); c; c = left.shift()) {
      try { await c.heard; } catch (err) {
        if (r.stopped) throw err;
        console.warn('Legenda:', err);
        c.note = 'Não consegui ouvir a fala deste corte. Ele saiu sem legenda.';
      }
      alive(r);
      try { await render(r, j, c); } catch (err) {
        if (r.stopped) throw err;
        console.warn('Corte:', err);
        c.state = 'error'; c.error = firstLine(err);
      }
      renderCuts();
    }
  };
  // Dois cortes por vez quando o computador faz a parte pesada; no caminho compatível, um só.
  await Promise.all(Array.from({ length: isSlow(j.video.file) ? 1 : 2 }, lane));
}

// O motor de legenda demora para abrir: fica aberto enquanto o mesmo vídeo estiver na tela.
let voice = null; // { tr, ready }

function openVoice() {
  if (voice) return voice;
  const v = {};
  v.tr = createTranscriber();
  v.ready = getModel().then(() => v.tr.load());
  v.ready.catch(() => { if (voice === v) closeVoice(); });
  voice = v;
  return v;
}
function closeVoice() { const v = voice; voice = null; v?.tr.close(); }

// O download segue sozinho, mesmo cancelando ou trocando de vídeo. Começa ao abrir a aba, para já estar pronto na hora de gerar.
const megas = (p) => `${Math.floor((p.got / p.total) * 100)}% (${Math.round(p.got / 1e6)} de ${Math.round(p.total / 1e6)} MB)`;
onModel((p) => {
  const e = $('voiceHint');
  e.hidden = !p;
  if (p) e.textContent = `Preparando as legendas, só na primeira vez: ${megas(p)}. Pode continuar usando.`;
  if (run?.busy) for (const c of run.cuts) if (c.hearing) tickCut(c);
});
function fetchEarly() {
  const net = navigator.connection;
  if (location.hash !== '#cortar' || opts.caption === 'sem' || net?.saveData || net?.type === 'cellular') return;
  getModel().catch((err) => console.warn('Motor de legenda:', err));
}
window.addEventListener('hashchange', fetchEarly);
fetchEarly();

/** Já baixou o motor de legenda alguma vez? Só então ele é aberto antes de a pessoa mandar gerar. */
async function voiceStored() {
  try { return (await (await caches.open('transformers-cache')).keys()).some((k) => /onnx/.test(k.url)); } catch { return false; }
}

async function hear(r, j, c) {
  alive(r);
  if (r.mute) return;
  c.hearing = true; renderCuts();
  try {
    const useSound = j.sound && covers(j.sync, c);
    const src = useSound ? j.sound.file : j.video.file;
    if (!useSound && !j.info.hasAudio) return;
    const rate = useSound ? j.sync.rate : 1;
    const offset = useSound ? j.sync.offsetSec : 0;
    // Ouve um pouco além do fim, para poder terminar numa frase completa.
    const after = listenEnd(c.start, c.end, Math.min(j.info.duration, ...r.cuts.filter((o) => o !== c && o.start >= c.end - 0.5).map((o) => o.start)));
    const from = Math.max(0, offset + rate * c.start);
    const len = offset + rate * after - from;
    if (len < 0.5) return;
    const pcm = await listen(native, engine, src, { start: from, len, sr: SAMPLE_RATE });
    alive(r);
    const v = openVoice();
    await Promise.race([v.ready, new Promise((ok) => { r.unmute = ok; })]);
    alive(r);
    if (r.mute) return;
    const words = await transcribeAudio(pcm, { asrPiece: (a) => v.tr.run(a), shouldStop: () => r.stopped });
    alive(r);
    const onVideo = toVideoTimeline(words, { offsetSec: offset, rate, windowStart: from, duration: j.info.duration });
    Object.assign(c, endOnSentence(c, onVideo, { ...r.limits, limit: after }));
    c.words = onVideo.filter((w) => w.start >= c.start - 0.05 && w.start < c.end - 0.05).map((w) => ({ text: w.text, start: Math.max(0, w.start - c.start), end: w.end - c.start }));
    c.captions = buildCaptions(c.words, { vertical: r.vertical, duration: c.end - c.start, font: r.o.font, big: r.o.big });
    c.title = firstPhrase(c.words);
    keep(r, j);
  } finally { c.hearing = false; }
}

const bytesOf = async (url) => { const res = await fetch(url); if (!res.ok) throw new Error('Não consegui carregar um arquivo do sistema. Verifique a internet.'); return new Uint8Array(await res.arrayBuffer()); };

async function render(r, j, c) {
  c.state = 'doing'; c.pct = 0; renderCuts();
  r.logo ||= r.o.logo ? await bytesOf('/brand/logo-video.png') : null;
  const versions = [];
  if (r.o.caption !== 'sem' && c.captions?.length) versions.push('com');
  if (r.o.caption !== 'com' || !versions.length) versions.push('sem');
  if (versions.includes('com')) r.font ||= { bytes: await bytesOf(fontUrl(r.o.font)) };
  if (r.o.caption !== 'sem' && !c.captions?.length && !c.note) c.note = r.mute ? 'Saiu sem legenda, como você pediu.' : 'Sem fala neste trecho: saiu sem legenda.';
  const made = await exportCut(native, engine, j.video.file, c, {
    versions: versions.map((v) => ({ captions: v === 'com' ? c.captions : null })), sound: await soundOf(j, c),
    vertical: r.vertical, frame: r.o.frame, info: j.info, logo: r.logo, spot: logoSpot(r.vertical, r.o), font: r.font, look: cleanLook(r.o),
    onProgress: (f) => { c.pct = f; tickCut(c); },
  });
  alive(r);
  versions.forEach((v, i) => {
    if (c.files[v]) URL.revokeObjectURL(c.files[v].url);
    const blob = new Blob([made[i]], { type: 'video/mp4' });
    c.files[v] = { blob, url: URL.createObjectURL(blob) };
    r.urls.push(c.files[v].url);
  });
  c.state = 'done';
  c.kept ||= {};
  c.versions = versions;
  for (const v of versions) {
    const blob = c.files[v].blob;
    keeping = keeping.then(async () => { c.kept[v] = await remember(blob, cutName(c, v, r, j), { replace: c.kept[v], kind: 'corte', sameName: r.resumed }); keep(r, j); });
  }
}
let keeping = Promise.resolve(); // um de cada vez, na ordem

// ---------- Resultado ----------

function cutName(c, v, r = run, j = job) {
  const n = String(r.cuts.indexOf(c) + 1).padStart(2, '0');
  const t = slugify(c.title || '');
  return `${baseName(j.video.name)} - corte ${n}${t ? ` - ${t}` : ''}${r.o.caption === 'duas' ? (v === 'com' ? ' (com legenda)' : ' (sem legenda)') : ''}.mp4`;
}

function stateText(c) {
  if (run.stopped) return 'Cancelado';
  if (c.state === 'doing') return `Gerando… ${Math.round((c.pct || 0) * 100)}%`;
  if (c.hearing && modelProgress()) return `Baixando as legendas, só na primeira vez: ${megas(modelProgress())}`;
  if (c.hearing) return 'Ouvindo a fala para a legenda…';
  return 'Na fila';
}
function tickCut(c) {
  const e = c.el?.querySelector('.wait:not(.err)');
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
    h('div', { class: 'acts' }, run.busy ? [modelProgress() && run.o.caption !== 'sem' && !run.mute && !done.length ? h('button', { type: 'button', class: 'btn', text: 'Fazer sem legenda', onclick: () => { run.mute = true; run.unmute?.(); renderCuts(); } }) : null, h('button', { type: 'button', class: 'btn', text: 'Cancelar', onclick: stop })]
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
    Object.assign(c, next, { words: null, captions: null, title: '', note: '', error: '', kept: {} });
  }
  Object.assign(c, { state: 'wait', files: {}, pct: 0, versions: null });
  r.busy = true; r.stopped = false;
  latest = r;
  keep(r, j);
  renderCuts();
  try {
    if (other) await processCuts(r, j, [c]); else await render(r, j, c);
  } catch (err) {
    if (r !== run) return;
    c.state = 'error'; c.error = r.stopped ? 'Cancelado' : firstLine(err);
  } finally {
    r.busy = false;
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
offerResume();
window.addEventListener('beforeunload', (e) => { if (run?.busy) e.preventDefault(); });
