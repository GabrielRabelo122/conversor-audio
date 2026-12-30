import { drawWave } from '/wave.js';
import { createLocalAudio, LocalUnavailable } from '/local-audio.js';
import { fetchDriveFile } from '/video/drive-link.js';
import { outputName, MediaError } from '/shared/media.js';
import { FORMATS, planFromMeta, quantizeKbps } from '/shared/planner.js';
import { remember } from '/history.js';
import { planVideo, SIZES } from '/video/compress.js';
import { h, choices, toggle, openSheet, closeSheet, refreshSheet, tickSheet, sheetView, bindHand, toast, isVideoFile, sizeText, saveUrl } from '/ui.js';

const $ = (sel) => document.querySelector(sel);
// Endereço do backend: vazio quando a interface é servida pelo próprio servidor.
const API = (window.APP_CONFIG && window.APP_CONFIG.apiBase) || '';
const nf = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 0 });

// A conversão roda no navegador de quem usa; o servidor fica de reserva. ?motor=servidor força a reserva.
let useLocal = window.crossOriginIsolated && new URLSearchParams(location.search).get('motor') !== 'servidor';
const local = createLocalAudio({ onStatus: () => {} });

const STORE_KEY = 'comunicacao-conviva:v1';
const MAX_UPLOAD = 4 * 1024 ** 3;
const UPLOAD_CONCURRENCY = 2;
const VIDEO_FORMATS = { mp4: 'MP4', mov: 'MOV', som: 'Só o som', webm: 'WebM', mkv: 'MKV' };

const defaults = { format: 'mp3', quality: 'balanced', customKbps: 192, targetOn: false, targetMB: 45, keepMetadata: true, video: 'mp4', height: 0, size: 'igual', videoMB: 100 };
const settings = loadSettings();

const files = new Map();
const uploadQueue = [];
let uploading = 0;
let uid = 0;
let pollTimer = null;

const el = {
  input: $('#fileInput'), driveForm: $('#driveForm'), driveUrl: $('#driveUrl'), list: $('#files'), listBox: $('#listBox'),
  listCount: $('#listCount'), clearAll: $('#clearAll'), saveAll: $('#saveAll'), rowTpl: $('#rowTemplate'),
};

// ---------- Opções ----------

function loadSettings() {
  try {
    const s = { ...defaults, ...JSON.parse(localStorage.getItem(STORE_KEY) || '{}') };
    if (!FORMATS[s.format]) s.format = defaults.format;
    if (!VIDEO_FORMATS[s.video]) s.video = defaults.video;
    if (!SIZES[s.size]) s.size = defaults.size;
    return s;
  } catch {
    return { ...defaults };
  }
}

function saveSettings() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(settings)); } catch { /* modo privado */ }
}

const audioSettings = (over = {}) => ({
  format: settings.format, quality: settings.quality, customKbps: settings.customKbps,
  targetMB: settings.targetOn ? settings.targetMB : null, keepMetadata: settings.keepMetadata, ...over,
});

/** O que fazer com o arquivo, conforme a escolha no pop-up. */
function wanted(asVideo) {
  if (!asVideo) return { audio: audioSettings() };
  if (settings.video === 'som') return { audio: { format: 'mp3', quality: 'balanced', customKbps: 192, targetMB: null, keepMetadata: true } };
  return { video: settings.video, height: settings.height, size: settings.size, targetMB: settings.videoMB };
}
const wantLabel = (w) => (w.video ? VIDEO_FORMATS[w.video] : FORMATS[w.audio.format].label);

// ---------- Pop-up: para qual formato? ----------

let more = false;     // mais formatos
let advanced = false; // mais opções

/** Quanto o vídeo vai pesar com a opção escolhida (null: sem comprimir ou ainda lendo). */
function videoPlan(entry, want) {
  if (!entry.meta?.video || want.size === 'igual') return null;
  return planVideo({ size: entry.size, duration: entry.meta.duration, hasAudio: entry.meta.hasAudio, ...entry.meta.video }, { mode: want.size, targetMB: want.targetMB, height: want.height });
}

const looksVideo = (e) => (e.meta ? !!e.meta.video : isVideoFile(e.file || { name: e.name }));

function askFormat(entries) {
  entries = entries.filter((e) => !e.removed && e.status !== 'error');
  if (!entries.length) return;
  const alive = () => entries.filter((e) => !e.removed);
  const set = (k, v) => { settings[k] = v; saveSettings(); refreshSheet(); };
  const asVideo = () => alive().length > 0 && alive().every(looksVideo);

  const estimate = (quality) => {
    try {
      const total = alive().reduce((s, e) => s + planFromMeta(e.meta, audioSettings({ quality, targetMB: null })).estimatedBytes, 0);
      return sizeText(total);
    } catch { return ''; }
  };

  const audioBody = () => {
    const f = FORMATS[settings.format];
    const known = ['mp3', 'wav', 'm4a'];
    const extra = ['flac', 'ogg', 'aac', 'opus'];
    const showMore = more || extra.includes(settings.format);
    const formats = [['mp3', 'MP3', 'abre em tudo'], ['wav', 'WAV', 'para editar'], ['m4a', 'M4A', 'menor, para celular'],
      ...(showMore ? extra.map((k) => [k, FORMATS[k].label, { flac: 'sem perda', ogg: 'livre', aac: 'para rádio e TV', opus: 'o menor de todos' }[k]]) : [])];
    const out = [h('h2', { text: 'Converter para qual formato?' }), choices('Formato', formats, settings.format, (v) => set('format', v))];
    if (known.includes(settings.format)) out.push(h('button', { type: 'button', class: 'more', 'data-key': 'mais', 'aria-expanded': String(showMore), onclick: () => { more = !more; refreshSheet(); }, text: more ? 'Menos formatos' : 'Mais formatos' }));
    if (!f.lossless && !settings.targetOn) {
      out.push(h('h3', { text: 'Qualidade' }), choices('Qualidade', [['max', 'Máxima', estimate('max')], ['balanced', 'Equilibrado', estimate('balanced')], ['compact', 'Leve', estimate('compact')],
        ...(settings.quality === 'custom' ? [['custom', 'Personalizada', `${quantizeKbps(f, settings.customKbps)} kbps`]] : [])], settings.quality, (v) => set('quality', v)));
    }
    out.push(h('button', { type: 'button', class: 'more', 'data-key': 'opcoes', 'aria-expanded': String(advanced), onclick: () => { advanced = !advanced; refreshSheet(); }, text: advanced ? 'Menos opções' : 'Mais opções' }));
    if (advanced) {
      out.push(toggle('Limitar o tamanho', 'A qualidade se ajusta para caber', settings.targetOn && !f.lossless, (v) => set('targetOn', v), 'limite'));
      if (settings.targetOn && !f.lossless) {
        out.push(h('label', { class: 'num' }, 'No máximo', h('input', {
          type: 'number', id: 'targetMB', min: 1, max: 100000, step: 1, inputmode: 'numeric', value: settings.targetMB, 'data-key': 'mb',
          oninput: (e) => { const v = Math.round(Number(e.target.value)); if (v >= 1 && v <= 100000) { settings.targetMB = v; saveSettings(); showWarn(); } },
        }), 'MB'));
      } else if (!f.lossless) {
        const out2 = h('output', { text: `${quantizeKbps(f, settings.customKbps)} kbps` });
        out.push(h('label', { class: 'num' }, 'Taxa exata', h('input', {
          type: 'range', id: 'kbps', min: f.minKbps, max: f.maxKbps, value: settings.customKbps, 'data-key': 'kbps',
          oninput: (e) => { settings.customKbps = Number(e.target.value); out2.textContent = `${quantizeKbps(f, settings.customKbps)} kbps`; },
          onchange: () => set('quality', 'custom'),
        }), out2));
      }
      out.push(toggle('Manter título, artista e capa', '', settings.keepMetadata, (v) => set('keepMetadata', v), 'dados'));
    }
    out.push(h('p', { class: 'warn', id: 'sheetWarn', hidden: !warnText(), text: warnText() }));
    return out;
  };
  const warnText = () => {
    for (const e of alive()) {
      if (!e.meta) continue;
      try { const n = planFromMeta(e.meta, audioSettings()).notes.find((x) => x.level === 'warn'); if (n) return n.text; } catch (err) { return err.message; }
    }
    return '';
  };
  const showWarn = () => { const w = document.getElementById('sheetWarn'); w.textContent = warnText(); w.hidden = !w.textContent; };

  const videoTotal = (mode) => alive().reduce((s, e) => s + (videoPlan(e, { ...wanted(true), size: mode })?.bytes || 0), 0);
  const videoNote = () => {
    if (settings.size === 'igual') return '';
    const notes = alive().map((e) => videoPlan(e, wanted(true))?.note).filter(Boolean);
    return notes[0] || (settings.size === 'leve' ? 'A imagem fica quase igual à do original.' : settings.size === 'bem' ? 'Boa para WhatsApp e celular. Numa tela grande dá para notar a diferença.' : '');
  };
  const showNote = () => { const w = document.getElementById('videoNote'); w.textContent = videoNote(); w.hidden = !w.textContent; };

  const videoBody = () => {
    const extra = ['webm', 'mkv'];
    const showMore = more || extra.includes(settings.video);
    const out = [h('h2', { text: 'Converter para qual formato?' }),
      choices('Formato', [['mp4', 'MP4', 'abre em tudo'], ['mov', 'MOV', 'para editar na Apple'], ['som', 'Só o som', 'em MP3'], ...(showMore ? [['webm', 'WebM', 'para sites'], ['mkv', 'MKV', 'para guardar']] : [])], settings.video, (v) => set('video', v)),
      h('button', { type: 'button', class: 'more', 'data-key': 'mais', 'aria-expanded': String(showMore), onclick: () => { more = !more; refreshSheet(); }, text: showMore ? 'Menos opções' : 'Mais opções' })];
    if (settings.video !== 'som') {
      const about = (mode) => { const t = videoTotal(mode); return t ? `cerca de ${sizeText(t)}` : ''; };
      out.push(h('h3', { text: 'Tamanho do arquivo' }), choices('Tamanho do arquivo', [
        ['igual', SIZES.igual, 'não comprime'], ['leve', SIZES.leve, about('leve') || 'imagem quase igual'],
        ['bem', SIZES.bem, about('bem') || 'para enviar'], ['limite', SIZES.limite, 'você escolhe os MB'],
      ], settings.size, (v) => set('size', v), { cols: 2 }));
      if (settings.size === 'limite') {
        out.push(h('label', { class: 'num' }, alive().length > 1 ? 'Cada vídeo com no máximo' : 'No máximo', h('input', {
          type: 'number', id: 'videoMB', min: 1, max: 4000, step: 1, inputmode: 'numeric', value: settings.videoMB, 'data-key': 'vmb',
          oninput: (e) => { const v = Math.round(Number(e.target.value)); if (v >= 1 && v <= 4000) { settings.videoMB = v; saveSettings(); showNote(); } },
        }), 'MB'));
      }
      out.push(h('p', { class: 'warn', id: 'videoNote', hidden: !videoNote(), text: videoNote() }));
    }
    if (settings.video !== 'som' && (more || settings.height)) out.push(h('h3', { text: 'Tamanho da imagem' }), choices('Tamanho da imagem', [[0, 'Original'], [1080, '1080p'], [720, '720p'], [480, '480p']], settings.height, (v) => set('height', v), { cols: 4 }));
    return out;
  };

  let drawnAs = asVideo();
  let hadMeta = false;
  openSheet({
    entries,
    title: () => (alive().length === 1 ? alive()[0].name : `${alive().length} arquivos`),
    sub: () => {
      const a = alive();
      const bad = a.find((e) => e.status === 'error');
      if (bad) return bad.error;
      const wait = a.find((e) => e.status === 'uploading');
      if (wait) return wait.note || wait.stage || 'Lendo o arquivo…';
      const dur = a.reduce((s, e) => s + (e.meta?.duration || 0), 0);
      return `${clock(dur)}, ${sizeText(a.reduce((s, e) => s + e.size, 0))}`;
    },
    progress: () => { const a = alive(); return a.length && a.some((e) => e.status === 'uploading') ? a.reduce((s, e) => s + (e.status === 'uploading' ? e.uploadPct : 1), 0) / a.length : null; },
    body: () => { drawnAs = asVideo(); return drawnAs ? videoBody() : audioBody(); },
    action: () => ({
      label: `Converter para ${asVideo() && settings.video === 'som' ? 'MP3' : wantLabel(wanted(asVideo()))}`,
      disabled: alive().every((e) => e.status === 'error'),
      run: () => {
        const w = wanted(asVideo());
        for (const e of alive()) {
          if (e.status === 'error') continue;
          e.want = w;
          if (e.status === 'ready') startJob(e); else renderRow(e); // se ainda está chegando, começa sozinho depois
        }
        closeSheet();
        el.listBox.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      },
    }),
    update() {
      const meta = alive().every((e) => e.meta);
      if (drawnAs !== asVideo() || (meta && !hadMeta)) { hadMeta = meta; refreshSheet(); } else tickSheet();
    },
  });
}

// ---------- Arquivos e envio ----------

const newEntry = (over) => ({
  localId: ++uid, name: 'audio', size: 0, file: null, status: 'uploading', uploadPct: 0, serverId: null, meta: null,
  job: null, want: null, error: null, src: 'original', el: null, removed: false, ...over,
});

function addFiles(list) {
  const added = [];
  for (const file of list) {
    const entry = newEntry({ name: file.name || 'audio', size: file.size, file });
    if (file.size > MAX_UPLOAD) Object.assign(entry, { status: 'error', error: 'Arquivo maior que o limite de 4 GB.' });
    else if (file.size === 0) Object.assign(entry, { status: 'error', error: 'Arquivo vazio.' });
    else uploadQueue.push(entry);
    files.set(entry.localId, entry);
    added.push(entry);
    renderRow(entry);
  }
  askFormat(added);
  pumpUploads();
}

function pumpUploads() {
  while (uploading < UPLOAD_CONCURRENCY && uploadQueue.length) {
    const entry = uploadQueue.shift();
    uploading++;
    upload(entry).finally(() => {
      uploading--;
      pumpUploads();
        });
  }
}

// ---------- Envio em partes, retomável ----------
// O arquivo vai em partes de 8 MB. Se a conexão cai, só a parte que falhou é refeita,
// e o envio continua de onde parou. O id do envio fica salvo, então ao recarregar a página
// basta escolher o mesmo arquivo para retomar.

const CHUNK_BYTES = 8 * 1024 * 1024;
const CHUNK_PARALLEL = 3;
const RESUME_KEY = 'conversor-audio:uploads';
const RETRY_MAX_MS = 15000;

class Permanent extends Error {} // erro que não adianta tentar de novo

function fingerprint(file) { return [file.name, file.size, file.lastModified].join('|'); }
function savedUploads() { try { return JSON.parse(localStorage.getItem(RESUME_KEY) || '{}'); } catch { return {}; } }
function rememberUpload(fp, id) { try { const m = savedUploads(); m[fp] = id; localStorage.setItem(RESUME_KEY, JSON.stringify(m)); } catch { /* sem armazenamento */ } }
function forgetUpload(fp) { try { const m = savedUploads(); delete m[fp]; localStorage.setItem(RESUME_KEY, JSON.stringify(m)); } catch { /* ignora */ } }

async function responseError(res) {
  let data = {}; try { data = await res.json(); } catch { /* sem corpo */ }
  const retriable = res.status >= 500 || res.status === 408 || res.status === 429;
  const err = retriable ? new Error(data.error || `Erro ${res.status}`) : new Permanent(data.error || `Erro ${res.status}`);
  err.status = res.status;
  return err;
}

async function jsonFetch(url, opts = {}) {
  let res;
  try { res = await fetch(url, opts); } catch { throw new Error('rede'); } // falha de rede: tenta de novo
  if (!res.ok) throw await responseError(res);
  return res.json();
}

// Envia uma parte. Usa XHR para ter o progresso de envio dessa parte.
function sendChunk(id, index, blob, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `${API}/api/uploads/${id}/chunks/${index}`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (ev) => onProgress(ev.loaded);
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) return resolve();
      let data = {}; try { data = JSON.parse(xhr.responseText); } catch { /* sem corpo */ }
      const retriable = xhr.status >= 500 || xhr.status === 408 || xhr.status === 429;
      const err = retriable ? new Error(data.error || `Erro ${xhr.status}`) : new Permanent(data.error || `Erro ${xhr.status}`);
      err.status = xhr.status;
      reject(err);
    };
    xhr.onerror = () => reject(new Error('rede'));
    xhr.onabort = () => reject(new Error('rede'));
    xhr.send(blob);
  });
}

// Repete a operação até dar certo, esperando mais a cada falha. Sem rede, espera voltar.
async function withRetry(entry, fn) {
  let delay = 1000;
  for (;;) {
    if (entry.removed) throw new Permanent('Envio cancelado.');
    try {
      const out = await fn();
      if (entry.note) { entry.note = ''; renderRow(entry); }
      return out;
    } catch (err) {
      if (err instanceof Permanent) throw err;
      entry.note = 'Conexão perdida. Tentando de novo: o envio continua de onde parou.';
      renderRow(entry);
      if (!navigator.onLine) await new Promise((r) => window.addEventListener('online', r, { once: true }));
      else await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, RETRY_MAX_MS);
    }
  }
}

async function uploadResumable(entry) {
  const file = entry.file;
  const fp = fingerprint(file);
  let up = null;
  const saved = savedUploads()[fp];
  if (saved) {
    try {
      up = (await withRetry(entry, () => jsonFetch(`${API}/api/uploads/${saved}`))).upload;
    } catch (err) {
      if (!(err instanceof Permanent)) throw err;
      forgetUpload(fp); // o servidor não tem mais esse envio: começa de novo
    }
  }
  if (!up) {
    up = (await withRetry(entry, () => jsonFetch(`${API}/api/uploads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: entry.name, size: file.size }),
    }))).upload;
    rememberUpload(fp, up.id);
  }
  entry.uploadId = up.id;

  const chunkBytes = up.chunkSize || CHUNK_BYTES;
  const bytesOf = (i) => Math.min(chunkBytes, file.size - i * chunkBytes);
  const have = new Set(up.received);
  const inflight = new Map(); // parte -> bytes enviados até agora
  let doneBytes = 0;
  have.forEach((i) => { doneBytes += bytesOf(i); });
  const report = () => {
    let s = doneBytes;
    inflight.forEach((v) => { s += v; });
    entry.uploadPct = Math.min(1, s / file.size);
    renderRow(entry);
  };
  report();

  const todo = [];
  for (let i = 0; i < up.chunks; i++) if (!have.has(i)) todo.push(i);
  let next = 0;
  let stop = false;
  const worker = async () => {
    while (next < todo.length && !stop) {
      if (entry.removed) { stop = true; return; }
      const i = todo[next++];
      const blob = file.slice(i * chunkBytes, i * chunkBytes + bytesOf(i));
      try {
        await withRetry(entry, () => {
          inflight.set(i, 0);
          return sendChunk(up.id, i, blob, (loaded) => { inflight.set(i, loaded); report(); });
        });
      } finally {
        inflight.delete(i);
      }
      doneBytes += blob.size;
      report();
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(CHUNK_PARALLEL, todo.length) }, worker));
  } catch (err) {
    stop = true;
    throw err;
  }
  if (entry.removed) throw new Permanent('Envio cancelado.');

  const res = await withRetry(entry, () => jsonFetch(`${API}/api/uploads/${up.id}/complete`, { method: 'POST' }));
  forgetUpload(fp);
  return res.file;
}

// ---------- Google Drive ----------

function addDriveLinks(text) {
  const links = text.split(/[\s,]+/).filter(Boolean);
  if (!links.length) return false;
  const added = links.map((url) => {
    const entry = newEntry({ name: 'Arquivo do Google Drive', driveUrl: url, stage: 'Abrindo o link…' });
    files.set(entry.localId, entry);
    uploadQueue.push(entry);
    renderRow(entry);
    return entry;
  });
  askFormat(added);
  pumpUploads();
  return true;
}

async function importDrive(entry) {
  // Criar a importação não é repetido em falha de rede, para não baixar o arquivo duas vezes.
  if (entry.removed) throw new Permanent('Importação cancelada.');
  let imp = (await jsonFetch(`${API}/api/imports`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: entry.driveUrl }),
  })).import;
  entry.importId = imp.id;
  while (imp.status === 'downloading') {
    if (entry.removed) {
      fetch(`${API}/api/imports/${imp.id}`, { method: 'DELETE' }).catch(() => {});
      throw new Permanent('Importação cancelada.');
    }
    if (imp.name) entry.name = imp.name;
    if (imp.total) entry.size = imp.total;
    entry.received = imp.received;
    entry.uploadPct = imp.total ? imp.received / imp.total : 0;
    renderRow(entry);
    await new Promise((r) => setTimeout(r, 500));
    imp = (await withRetry(entry, () => jsonFetch(`${API}/api/imports/${imp.id}`))).import;
  }
  if (imp.status !== 'done') throw new Permanent(imp.error || 'Falha ao baixar do Drive.');
  entry.name = imp.file.name;
  entry.size = imp.file.size;
  return imp.file;
}

// Prepara o arquivo no navegador: traz do Drive, se for link, e lê os metadados.
async function prepareLocal(entry) {
  if (!entry.file) {
    entry.abort = new AbortController();
    try {
      entry.file = await fetchDriveFile(entry.driveUrl, {
        signal: entry.abort.signal,
        onProgress: (text, f, name) => {
          entry.stage = text;
          entry.uploadPct = f || 0;
          if (name) entry.name = name;
          renderRow(entry);
        },
      });
    } catch (err) {
      throw new Permanent(err.message);
    }
    entry.name = entry.file.name;
    entry.size = entry.file.size;
  }
  entry.stage = 'Lendo o arquivo…';
  renderRow(entry);
  let meta;
  try {
    meta = await local.describe(entry.file);
  } catch (err) {
    if (err instanceof MediaError) throw new Permanent(err.message);
    useLocal = false; // o motor não abriu neste aparelho: segue pelo servidor
    return sendToServer(entry);
  }
  entry.meta = meta;
  entry.localUrl = URL.createObjectURL(entry.file);
  return { id: null, meta };
}

function sendToServer(entry) {
  entry.stage = null;
  entry.uploadPct = 0;
  return entry.file ? uploadResumable(entry) : importDrive(entry);
}

function upload(entry) {
  return (useLocal ? prepareLocal(entry) : sendToServer(entry))
    .then((f) => {
      entry.serverId = f.id;
      entry.meta = f.meta;
      entry.uploadId = null;
      entry.stage = null;
      entry.note = '';
      entry.status = 'ready';
      if (entry.removed) { if (entry.serverId) fetch(`${API}/api/files/${entry.serverId}`, { method: 'DELETE' }); return; }
      if (entry.meta.hasAudio !== false) loadPeaks(entry);
      if (entry.want) startJob(entry); // já escolheu o formato enquanto o arquivo chegava
    })
    .catch((err) => {
      if (entry.removed) return;
      entry.status = 'error';
      entry.note = '';
      entry.error = err instanceof Permanent ? err.message
        : entry.driveUrl ? 'Não consegui baixar do Drive. Tente de novo.' : 'Não consegui enviar o arquivo.';
    })
    .finally(() => renderRow(entry));
}

function retryEntry(entry) {
  Object.assign(entry, { status: 'uploading', error: null, uploadPct: 0, stage: null, job: null, importId: null });
  uploadQueue.push(entry);
  renderRow(entry);
  pumpUploads();
}

async function removeEntry(entry) {
  entry.removed = true;
  entry.el?.querySelector('audio').pause();
  files.delete(entry.localId);
  entry.el?.remove();
  entry.abort?.abort();
  if (entry.file) local.cancel(entry.file);
  for (const u of [entry.localUrl, entry.job?.url]) if (u) URL.revokeObjectURL(u);
  if (entry.serverId) {
    fetch(`${API}/api/files/${entry.serverId}`, { method: 'DELETE' }).catch(() => {});
  } else if (entry.importId) {
    fetch(`${API}/api/imports/${entry.importId}`, { method: 'DELETE' }).catch(() => {});
  } else if (entry.uploadId) {
    fetch(`${API}/api/uploads/${entry.uploadId}`, { method: 'DELETE' }).catch(() => {});
    if (entry.file) forgetUpload(fingerprint(entry.file));
  }
  refreshList();
  sheetView()?.update?.();
}

function clearAll() {
  for (const entry of [...files.values()]) removeEntry(entry);
}

// ---------- Conversão ----------

function isActive(entry) {
  return !!entry.job && (entry.job.status === 'queued' || entry.job.status === 'running');
}

/** Endereço do áudio original para ouvir. */
const originalUrl = (entry) => entry.localUrl || (entry.serverId ? `${API}/api/files/${entry.serverId}/audio` : null);

async function startLocalJob(entry, want, plan) {
  const job = {
    id: `local-${++uid}`, local: true, want, status: 'queued', progress: 0, speed: null, error: null, plan,
    outputName: want.video ? `${entry.name.replace(/\.[^.]+$/, '')} (${want.size === 'igual' ? 'convertido' : 'comprimido'}).${want.video}` : outputName(entry.name, plan.ext, want.audio),
    outputSize: null, durationSec: entry.meta.duration,
  };
  if (entry.job?.url) URL.revokeObjectURL(entry.job.url);
  entry.job = job;
  entry.error = null;
  renderRow(entry);
  try {
    const info = entry.meta.video;
    const small = want.video && videoPlan(entry, want);
    const blob = await local.convert({
      file: entry.file, plan, meta: entry.meta, duration: entry.meta.duration,
      video: want.video && { info, format: want.video, height: want.height, quality: info.vcodec === 'h264' && !want.height && !small ? 'original' : 'alta', speed: 'equilibrada', ...(small && { height: small.height, videoBitrate: small.videoBitrate, audioBitrate: small.audioBitrate, limitBytes: want.size === 'limite' ? want.targetMB * 1e6 : 0 }) },
      onUpdate: ({ outSeconds, speed }) => {
        job.status = 'running';
        job.progress = Math.min(1, outSeconds / (job.durationSec || Infinity));
        job.speed = speed;
        renderRow(entry);
      },
    });
    if (entry.removed) return;
    Object.assign(job, { status: 'done', progress: 1, outputSize: blob.size, url: URL.createObjectURL(blob) });
    renderRow(entry);
    remember(blob, job.outputName);
  } catch (err) {
    if (entry.removed) return;
    if (err instanceof LocalUnavailable && want.audio) return startServerJob(entry, want);
    job.status = err.name === 'AbortError' ? 'cancelled' : 'error';
    job.error = err.message.split('\n')[0];
    renderRow(entry);
  }
}

function startJob(entry) {
  const want = entry.want;
  if (want.video && !entry.meta.video) { entry.job = { status: 'error', want, error: 'Este arquivo não tem imagem para converter em vídeo.' }; return renderRow(entry); }
  if (want.audio && entry.meta.hasAudio === false) { entry.job = { status: 'error', want, error: 'Este vídeo não tem som.' }; return renderRow(entry); }
  let plan = null;
  if (want.audio) try { plan = planFromMeta(entry.meta, want.audio); } catch { /* o servidor explica o erro */ }
  if (want.video || (useLocal && entry.localUrl && plan && local.supports(plan))) return startLocalJob(entry, want, plan);
  return startServerJob(entry, want);
}

async function startServerJob(entry, want) {
  if (entry.job?.url) URL.revokeObjectURL(entry.job.url);
  entry.job = null;
  try {
    if (!entry.serverId) {
      // O arquivo só está no navegador: envia agora.
      entry.status = 'uploading';
      entry.serverId = (await sendToServer(entry)).id;
      entry.uploadId = null;
      entry.status = 'ready';
      if (entry.removed) { fetch(`${API}/api/files/${entry.serverId}`, { method: 'DELETE' }).catch(() => {}); return; }
    }
    const res = await api(API + '/api/jobs', { method: 'POST', body: { fileId: entry.serverId, settings: want.audio } });
    entry.job = { ...res.job, want };
    entry.error = null;
    addPending(res.job);
  } catch (err) {
    entry.job = null;
    entry.status = 'error';
    entry.error = err.message;
  }
  renderRow(entry);
  ensurePolling();
}

function ensurePolling() {
  if (!pollTimer) pollTimer = setInterval(pollJobs, 400);
}

async function pollJobs() {
  const active = [...files.values()].filter((e) => isActive(e) && !e.job.local);
  if (!active.length) {
    clearInterval(pollTimer);
    pollTimer = null;
    return;
  }
  await Promise.all(active.map(async (entry) => {
    try {
      const res = await api(`${API}/api/jobs/${entry.job.id}`);
      entry.job = { ...res.job, want: entry.job.want };
      if (entry.job.status === 'done') keepFromServer(entry.job);
      else if (!isActive(entry)) forgetPending(entry.job.id);
    } catch (err) {
      entry.job = { ...entry.job, status: 'error', error: err.message };
    }
    renderRow(entry);
  }));
}

// Conversões feitas no servidor: anotadas até a cópia chegar aqui, mesmo se a página fechar antes.
const PENDING = 'comunicacao-conviva:no-servidor';
const pending = () => { try { return JSON.parse(localStorage.getItem(PENDING)) || []; } catch { return []; } };
const setPending = (list) => { try { localStorage.setItem(PENDING, JSON.stringify(list.slice(-15))); } catch { /* modo privado */ } };
const forgetPending = (id) => setPending(pending().filter((p) => p.id !== id));
const addPending = (job) => setPending([...pending(), { id: job.id, name: job.outputName }]);
const fetching = new Set();

/** O servidor apaga depois de um tempo; a cópia fica nos últimos arquivos. */
async function keepFromServer(job) {
  if (fetching.has(job.id)) return;
  fetching.add(job.id);
  try {
    const res = await fetch(`${API}/api/jobs/${job.id}/download`);
    if (res.ok) await remember(await res.blob(), job.outputName, { id: `servidor-${job.id}` });
    if (res.ok || res.status === 404) forgetPending(job.id);
  } catch (err) { console.warn('Últimos arquivos:', err); } finally { fetching.delete(job.id); }
}

/** Na volta à página: busca o que o servidor terminou enquanto ela estava fechada. */
async function collectPending() {
  let waiting = false;
  for (const p of pending()) {
    try {
      const res = await fetch(`${API}/api/jobs/${p.id}`);
      if (res.status === 404) { forgetPending(p.id); continue; }
      const { job } = await res.json();
      if (job.status === 'done') await keepFromServer({ id: p.id, outputName: p.name });
      else if (job.status === 'queued' || job.status === 'running') waiting = true;
      else forgetPending(p.id);
    } catch (err) { console.warn('Últimos arquivos:', err); waiting = true; }
  }
  if (waiting) setTimeout(collectPending, 5000);
}

async function cancelJob(entry) {
  if (!entry.job) return;
  if (entry.job.local) return local.cancel(entry.file);
  await fetch(`${API}/api/jobs/${entry.job.id}`, { method: 'DELETE' }).catch(() => {});
  pollJobs();
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    method: opts.method || 'GET',
    headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let data = {};
  try { data = await res.json(); } catch { /* sem corpo */ }
  if (!res.ok) throw new Error(data.error || `Erro ${res.status}`);
  return data;
}

// ---------- Lista ----------

function statusFor(entry) {
  const goal = entry.want ? `, depois converte para ${entry.want.video ? VIDEO_FORMATS[entry.want.video] : FORMATS[entry.want.audio.format].label}` : '';
  if (entry.status === 'uploading') {
    const text = entry.stage || (entry.driveUrl ? `Chegando do Drive… ${pct(entry.uploadPct)}` : `Enviando… ${pct(entry.uploadPct)}`);
    return { text: entry.note || text + goal, bar: entry.uploadPct, cls: entry.note ? 'warn' : '' };
  }
  if (entry.status === 'error') return { text: entry.error, cls: 'err' };
  const job = entry.job;
  if (!job) return { text: `${clock(entry.meta.duration)}, ${sizeText(entry.size)}`, cls: '' };
  const label = wantLabel(job.want);
  switch (job.status) {
    case 'queued': return { text: 'Na fila', cls: '', bar: 0 };
    case 'running': {
      const p = job.progress || 0;
      const left = job.speed ? (job.durationSec * (1 - p)) / job.speed : 0;
      return { text: `Convertendo para ${label}… ${pct(p)}${left > 3 ? `, faltam ${fmtDur(left)}` : ''}`, bar: p, cls: '' };
    }
    case 'done': {
      const change = Math.round((Math.abs(job.outputSize - entry.size) / entry.size) * 100);
      return { text: `Pronto em ${label}, ${sizeText(job.outputSize)}${change ? ` (${nf.format(change)}% ${job.outputSize < entry.size ? 'menor' : 'maior'})` : ''}`, cls: 'ok' };
    }
    case 'cancelled': return { text: 'Cancelado', cls: '' };
    default: return { text: job.error || 'Falha na conversão.', cls: 'err' };
  }
}

function renderRow(entry) {
  if (entry.removed) return;
  if (!entry.el) {
    entry.el = el.rowTpl.content.firstElementChild.cloneNode(true);
    entry.el.querySelector('.remove').addEventListener('click', () => removeEntry(entry));
    bindPlayer(entry);
    entry.el.querySelectorAll('[data-src]').forEach((b) => b.addEventListener('click', () => setSrc(entry, b.dataset.src)));
    el.list.prepend(entry.el);
  }
  const root = entry.el;
  const name = root.querySelector('.name');
  name.textContent = entry.name;
  name.title = entry.name;
  const st = statusFor(entry);
  const status = root.querySelector('.status');
  if (status.textContent !== st.text) status.textContent = st.text;
  status.className = `status ${st.cls}`;
  const bar = root.querySelector('.progress');
  bar.hidden = st.bar == null;
  bar.firstElementChild.style.width = pct(st.bar);
  root.querySelector('.play').disabled = !canPlay(entry);
  root.querySelector('.player').hidden = entry.status !== 'ready' || !canPlay(entry);
  root.querySelector('.seg').hidden = !(entry.job?.status === 'done' && entry.job.want.audio);
  renderActions(entry);
  drawClip(entry);

  const notes = entry.job?.status === 'done' ? entry.job.plan?.notes || [] : [];
  const box = root.querySelector('.notes');
  box.replaceChildren(...notes.map((n) => h('p', { class: n.level === 'warn' ? 'warn' : '', text: n.text })));
  box.hidden = !notes.length;

  refreshList();
  if (sheetView()?.entries?.includes(entry)) sheetView().update();
}

function renderActions(entry) {
  const job = entry.job;
  const key = `${entry.status}|${job?.status || ''}|${job?.id || ''}`;
  if (entry.actionsKey === key) return;
  entry.actionsKey = key;
  // Nova conversão pronta: o player do "Convertido" passa a apontar para ela.
  if (job?.status === 'done') { if (entry.src === 'converted') setSrc(entry, 'converted'); } else if (entry.src === 'converted') setSrc(entry, 'original');
  const b = (text, run, go) => h('button', { type: 'button', class: `btn${go ? ' go' : ''}`, text, onclick: run });
  let nodes = [];
  if (entry.status === 'error') { if (entry.size <= MAX_UPLOAD && (entry.driveUrl || entry.size)) nodes = [b('Tentar de novo', () => retryEntry(entry))]; }
  else if (entry.status === 'ready' && !job) nodes = [b('Converter', () => askFormat([entry]), true)];
  else if (isActive(entry)) nodes = [b('Cancelar', () => cancelJob(entry))];
  else if (job?.status === 'done') {
    nodes = [b('Outro formato', () => askFormat([entry])), h('a', { class: 'btn go', href: job.url || `${API}/api/jobs/${job.id}/download`, download: job.outputName, text: `Baixar ${job.want.video ? VIDEO_FORMATS[job.want.video] : FORMATS[job.want.audio.format].label}` })];
  } else if (job) nodes = [b('Outro formato', () => askFormat([entry])), b('Tentar de novo', () => startJob(entry))];
  entry.el.querySelector('.actions').replaceChildren(...nodes);
}

function refreshList() {
  const all = [...files.values()];
  const done = all.filter((e) => e.job?.status === 'done');
  el.listBox.hidden = !all.length;
  document.getElementById('converter').classList.toggle('has-files', all.length > 0);
  el.listCount.textContent = all.length === 1 ? 'Seu arquivo' : `Seus ${all.length} arquivos`;
  el.saveAll.hidden = done.length < 2;
  el.saveAll.textContent = `Baixar os ${done.length} prontos`;
}

// ---------- Player e forma de onda ----------

const audioOf = (entry) => entry.el.querySelector('audio');
const lengthOf = (entry) => entry.meta?.duration || 0;
const canPlay = (entry) => entry.status === 'ready' && !!originalUrl(entry) && entry.meta?.hasAudio !== false;

function loadPeaks(entry) {
  if (entry.localUrl) {
    local.requestPeaks(entry.file, entry.meta.duration, (p) => { entry.peaks = p; drawClip(entry); });
    return;
  }
  api(`${API}/api/files/${entry.serverId}/peaks`)
    .then((r) => { entry.peaks = r.peaks; drawClip(entry); })
    .catch(() => { /* sem forma de onda: o player funciona igual */ });
}

function drawClip(entry) {
  if (!entry.el || entry.removed) return;
  const clip = entry.el.querySelector('.clip');
  const dur = lengthOf(entry);
  const job = entry.job;
  // Parte colorida = já convertida.
  const filled = job?.status === 'done' ? 1 : (job?.status === 'running' ? job.progress || 0 : 0);
  drawWave(clip.querySelector('canvas'), {
    peaks: entry.peaks, filled, head: dur && entry.pos != null ? entry.pos / dur : null,
  });
  clip.classList.toggle('waiting', !entry.peaks && entry.status !== 'error');
  clip.tabIndex = originalUrl(entry) && dur ? 0 : -1;
  clip.setAttribute('aria-valuemax', String(Math.round(dur)));
  clip.setAttribute('aria-valuenow', String(Math.round(entry.pos || 0)));
  clip.setAttribute('aria-valuetext', `${clock(entry.pos || 0)} de ${clock(dur)}`);
  const c = entry.el.querySelector('.clock');
  c.hidden = entry.pos == null || !dur;
  c.textContent = `${clock(entry.pos || 0)} / ${clock(dur)}`;
}

function clock(sec) {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(h ? 2 : 1, '0');
  return `${h ? `${h}:` : ''}${mm}:${String(s % 60).padStart(2, '0')}`;
}

function togglePlay(entry) {
  const audio = audioOf(entry);
  if (!audio.getAttribute('src')) setSrc(entry, entry.src);
  if (audio.paused) {
    entry.playing = true;
    audio.play().catch((err) => { if (err.name !== 'AbortError') playFailed(entry); });
  } else {
    entry.playing = false;
    audio.pause();
  }
}

function playFailed(entry) {
  entry.playing = false;
  if (entry.removed) return;
  toast(`O navegador não consegue tocar ${entry.name}, mas a conversão funciona normalmente.`);
}

function seek(entry, sec) {
  const dur = lengthOf(entry);
  if (!originalUrl(entry) || !dur) return;
  entry.pos = Math.max(0, Math.min(dur, sec));
  const audio = audioOf(entry);
  if (!audio.getAttribute('src')) setSrc(entry, entry.src);
  if (audio.readyState >= 1) audio.currentTime = Math.min(entry.pos, audio.duration || entry.pos);
  drawClip(entry);
}

function bindPlayer(entry) {
  const audio = audioOf(entry);
  const play = entry.el.querySelector('.play');
  const clip = entry.el.querySelector('.clip');
  // Site em outro domínio: sem isto o isolamento de origem bloqueia o áudio do servidor.
  if (API) audio.crossOrigin = 'anonymous';
  play.addEventListener('click', () => togglePlay(entry));
  const mark = (on) => {
    play.classList.toggle('on', on);
    play.setAttribute('aria-label', on ? 'Pausar' : 'Ouvir');
  };
  const tick = () => {
    if (audio.readyState >= 1 && !entry.loading) entry.pos = audio.currentTime;
    drawClip(entry);
    if (!audio.paused && !entry.removed) requestAnimationFrame(tick);
  };
  audio.addEventListener('play', () => {
    for (const other of files.values()) if (other !== entry && other.el) { other.playing = false; audioOf(other).pause(); }
    mark(true);
    tick();
  });
  audio.addEventListener('pause', () => mark(false));
  audio.addEventListener('ended', () => { entry.playing = false; mark(false); });
  audio.addEventListener('error', () => { if (audio.getAttribute('src')) playFailed(entry); });
  // Ao trocar entre original e convertido, volta para a mesma posição.
  audio.addEventListener('loadedmetadata', () => {
    if (entry.pos > 0) audio.currentTime = Math.min(entry.pos, audio.duration || entry.pos);
    entry.loading = false;
    if (entry.playing) audio.play().catch(() => {});
  });
  const at = (e) => {
    const r = clip.getBoundingClientRect();
    return ((e.clientX - r.left) / r.width) * lengthOf(entry);
  };
  clip.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !originalUrl(entry)) return;
    clip.setPointerCapture(e.pointerId);
    seek(entry, at(e));
  });
  clip.addEventListener('pointermove', (e) => { if (clip.hasPointerCapture(e.pointerId)) seek(entry, at(e)); });
  clip.addEventListener('keydown', (e) => {
    const step = { ArrowLeft: -5, ArrowRight: 5, PageDown: -30, PageUp: 30 }[e.key];
    if (step) seek(entry, (entry.pos || 0) + step);
    else if (e.key === 'Home') seek(entry, 0);
    else if (e.key === ' ' || e.key === 'Enter') togglePlay(entry);
    else return;
    e.preventDefault();
  });
}

// Alterna entre original e convertido mantendo a posição e o estado de reprodução.
function setSrc(entry, which) {
  entry.src = which;
  const audio = audioOf(entry);
  const url = which === 'converted' && entry.job?.status === 'done'
    ? entry.job.url || `${API}/api/jobs/${entry.job.id}/audio`
    : originalUrl(entry);
  entry.el.querySelectorAll('[data-src]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.src === which)));
  if (audio.getAttribute('src') === url) return;
  entry.loading = true;
  audio.preload = 'metadata';
  audio.src = url;
  audio.load();
}

// ---------- Utilitários e início ----------

const pct = (x) => `${Math.floor((x || 0) * 100)}%`;

function fmtDur(sec) {
  const s = Math.round(sec);
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.ceil(s / 60)} min`;
  return `${Math.floor(s / 3600)} h ${Math.ceil((s % 3600) / 60)} min`;
}

function showTab() {
  const cutting = location.hash === '#cortar';
  $('#converter').hidden = cutting;
  $('#cortar').hidden = !cutting;
  for (const [id, on] of [['#navConverter', !cutting], ['#navCortar', cutting]]) {
    if (on) $(id).setAttribute('aria-current', 'page'); else $(id).removeAttribute('aria-current');
  }
  closeSheet();
  toast('');
  scrollTo(0, 0);
  for (const e of files.values()) drawClip(e);
}

function init() {
  bindHand($('#converter'), addFiles);
  window.addEventListener('hashchange', showTab);
  showTab();
  new ResizeObserver(() => { for (const e of files.values()) drawClip(e); }).observe(el.list);
  el.clearAll.addEventListener('click', clearAll);
  el.saveAll.addEventListener('click', async () => {
    for (const e of files.values()) {
      if (e.job?.status !== 'done') continue;
      saveUrl(e.job.url || `${API}/api/jobs/${e.job.id}/download`, e.job.outputName);
      await new Promise((r) => setTimeout(r, 400)); // o navegador descarta downloads disparados juntos
    }
  });
  el.driveForm.addEventListener('submit', (e) => {
    e.preventDefault();
    if (addDriveLinks(el.driveUrl.value)) el.driveUrl.value = '';
    else el.driveUrl.focus();
  });
  window.addEventListener('beforeunload', (e) => { if ([...files.values()].some((x) => isActive(x) && x.job.local)) e.preventDefault(); });
  fetch(`${API}/api/health`).catch(() => {}); // acorda o servidor, para o Drive responder rápido
  collectPending();
}

init();
