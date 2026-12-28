import { drawWave, artPeaks } from '/wave.js';
import { createLocalAudio, LocalUnavailable } from '/local-audio.js';
import { fetchDriveFile } from '/video/drive-link.js';
import { outputName, MediaError } from '/shared/media.js';
import { FORMATS, QUALITIES, planFromMeta, quantizeKbps, fmtMB } from '/shared/planner.js';

const $ = (sel) => document.querySelector(sel);
// Endereço do backend: vazio quando a interface é servida pelo próprio servidor.
const API = (window.APP_CONFIG && window.APP_CONFIG.apiBase) || '';
const nf = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 1 });
const nfInt = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 0 });

// No site hospedado, a conversão roda no navegador de quem usa (o servidor é pequeno e fica de reserva).
// No próprio computador, o FFmpeg nativo do servidor local é mais rápido.
const engineChoice = new URLSearchParams(location.search).get('motor');
const onThisMachine = !API && /^(localhost|127\.|\[::1\])/.test(location.hostname);
let useLocal = window.crossOriginIsolated && (engineChoice ? engineChoice === 'navegador' : !onThisMachine);
const local = createLocalAudio({ onStatus: (t) => { engineStatus = t; showEngine(); } });
let engineStatus = '';

const STORE_KEY = 'conversor-audio:v1';
const FORMAT_ORDER = ['mp3', 'm4a', 'aac', 'ogg', 'opus', 'flac', 'wav'];
const QUALITY_ORDER = ['max', 'balanced', 'compact', 'custom'];
const QUALITY_HINT = {
  max: 'Melhor fidelidade possível',
  balanced: 'Ótimo equilíbrio entre som e tamanho',
  compact: 'Arquivo menor, som ainda limpo',
  custom: 'Você define a taxa de bits',
};
const TARGET_PRESETS = [10, 25, 45, 100, 250];
const MAX_UPLOAD = 4 * 1024 ** 3;
const UPLOAD_CONCURRENCY = 2;
const CODEC_NAMES = { mp3: 'MP3', aac: 'AAC', flac: 'FLAC', vorbis: 'Vorbis', opus: 'Opus', alac: 'ALAC' };
const OUT_CODEC = { mp3: 'MP3', m4a: 'AAC', aac: 'AAC', ogg: 'Vorbis', opus: 'Opus', flac: 'FLAC' };

const defaults = { format: 'mp3', quality: 'balanced', customKbps: 192, targetOn: false, targetMB: 45, keepMetadata: true };
const settings = loadSettings();

const files = new Map();
const uploadQueue = [];
let uploading = 0;
let uid = 0;
let pollTimer = null;

const el = {
  work: $('#work'),
  drop: $('#drop'),
  dropArt: $('#dropArt'),
  input: $('#fileInput'),
  driveForm: $('#driveForm'),
  driveUrl: $('#driveUrl'),
  list: $('#files'),
  listHead: $('#listHead'),
  listCount: $('#listCount'),
  clearAll: $('#clearAll'),
  saveAll: $('#saveAll'),
  alert: $('#alert'),
  formats: $('#formats'),
  qualities: $('#qualities'),
  customBox: $('#customBox'),
  kbps: $('#kbps'),
  kbpsOut: $('#kbpsOut'),
  losslessHint: $('#losslessHint'),
  targetOn: $('#targetOn'),
  targetBox: $('#targetBox'),
  targetChips: $('#targetChips'),
  targetMB: $('#targetMB'),
  keepMeta: $('#keepMeta'),
  summary: $('#summary'),
  convert: $('#convert'),
  engine: $('#engine'),
  engineText: $('#engineText'),
  rowTpl: $('#rowTemplate'),
};

// ---------- Configurações ----------

function loadSettings() {
  try {
    return { ...defaults, ...JSON.parse(localStorage.getItem(STORE_KEY) || '{}') };
  } catch {
    return { ...defaults };
  }
}

function saveSettings() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(settings)); } catch { /* modo privado */ }
}

function apiSettings() {
  return {
    format: settings.format,
    quality: settings.quality,
    customKbps: settings.customKbps,
    targetMB: settings.targetOn ? settings.targetMB : null,
    keepMetadata: settings.keepMetadata,
  };
}

function renderPanel() {
  const f = FORMATS[settings.format];
  const lossless = f.lossless;
  const targetOn = settings.targetOn;

  el.formats.replaceChildren(...FORMAT_ORDER.map((key) => {
    const fm = FORMATS[key];
    const b = button('chip', fm.label, { role: 'radio', 'aria-checked': String(key === settings.format), 'data-format': key });
    const tag = document.createElement('span');
    tag.className = 'tag';
    tag.textContent = fm.lossless ? 'sem perda' : 'compactado';
    b.append(tag);
    return b;
  }));

  el.qualities.setAttribute('aria-disabled', String(lossless || targetOn));
  el.qualities.replaceChildren(...QUALITY_ORDER.map((key) => {
    const q = QUALITIES[key];
    const value = key === 'custom'
      ? `${quantizeKbps(f, settings.customKbps)} kbps`
      : `${q.lossy[f.key]} kbps`;
    const b = button('option', null, {
      role: 'radio', 'aria-checked': String(key === settings.quality), 'data-quality': key,
      disabled: lossless || targetOn ? 'true' : null,
    });
    const main = document.createElement('span');
    main.className = 'opt-main';
    const name = document.createElement('span');
    name.className = 'opt-name';
    name.textContent = q.label;
    const hint = document.createElement('span');
    hint.className = 'opt-hint';
    hint.textContent = QUALITY_HINT[key];
    main.append(name, hint);
    const val = document.createElement('span');
    val.className = 'opt-val';
    val.textContent = lossless ? '' : value;
    b.append(main, val);
    return b;
  }));

  el.losslessHint.hidden = !lossless;
  el.customBox.hidden = lossless || targetOn || settings.quality !== 'custom';
  el.kbps.min = f.minKbps;
  el.kbps.max = f.maxKbps;
  el.kbps.value = settings.customKbps;
  el.kbpsOut.textContent = `${quantizeKbps(f, settings.customKbps)} kbps`;

  el.targetOn.setAttribute('aria-checked', String(targetOn));
  el.targetOn.classList.toggle('on', targetOn);
  el.targetBox.hidden = !targetOn;
  el.targetChips.replaceChildren(...TARGET_PRESETS.map((mb) => {
    const b = button('', `${mb} MB`, { 'aria-pressed': String(mb === Number(settings.targetMB)), 'data-target': mb });
    return b;
  }));
  el.targetMB.value = settings.targetMB;

  el.keepMeta.setAttribute('aria-checked', String(settings.keepMetadata));
  el.keepMeta.classList.toggle('on', settings.keepMetadata);
}

function button(className, text, attrs = {}) {
  const b = document.createElement('button');
  b.type = 'button';
  if (className) b.className = className;
  if (text != null) b.textContent = text;
  for (const [k, v] of Object.entries(attrs)) {
    if (v != null) b.setAttribute(k, v);
  }
  return b;
}

function bindPanel() {
  el.formats.addEventListener('click', (e) => {
    const b = e.target.closest('[data-format]');
    if (!b) return;
    settings.format = b.dataset.format;
    afterSettingsChange();
  });
  el.qualities.addEventListener('click', (e) => {
    const b = e.target.closest('[data-quality]');
    if (!b || b.disabled) return;
    settings.quality = b.dataset.quality;
    afterSettingsChange();
  });
  el.kbps.addEventListener('input', () => {
    settings.customKbps = Number(el.kbps.value);
    el.kbpsOut.textContent = `${quantizeKbps(FORMATS[settings.format], settings.customKbps)} kbps`;
    saveSettings();
    refreshRows();
  });
  el.targetOn.addEventListener('click', () => {
    settings.targetOn = !settings.targetOn;
    afterSettingsChange();
  });
  el.targetChips.addEventListener('click', (e) => {
    const b = e.target.closest('[data-target]');
    if (!b) return;
    settings.targetMB = Number(b.dataset.target);
    afterSettingsChange();
  });
  el.targetMB.addEventListener('input', () => {
    const v = Math.round(Number(el.targetMB.value));
    if (v >= 1 && v <= 100000) {
      settings.targetMB = v;
      el.targetChips.querySelectorAll('[data-target]').forEach((c) => c.setAttribute('aria-pressed', String(Number(c.dataset.target) === v)));
      saveSettings();
      refreshRows();
    }
  });
  el.keepMeta.addEventListener('click', () => {
    settings.keepMetadata = !settings.keepMetadata;
    afterSettingsChange();
  });
}

function afterSettingsChange() {
  saveSettings();
  renderPanel();
  refreshRows();
}

// ---------- Arquivos e envio ----------

function addFiles(list) {
  const picked = [...list];
  if (!picked.length) return;
  for (const file of picked) {
    const entry = {
      localId: ++uid, name: file.name || 'audio', size: file.size, file,
      status: 'uploading', uploadPct: 0, serverId: null, meta: null,
      job: null, error: null, compareOpen: false, compareSrc: 'original', el: null, removed: false,
    };
    if (file.size > MAX_UPLOAD) {
      entry.status = 'error';
      entry.error = 'Arquivo maior que o limite de 4 GB.';
    } else if (file.size === 0) {
      entry.status = 'error';
      entry.error = 'Arquivo vazio.';
    } else {
      uploadQueue.push(entry);
    }
    files.set(entry.localId, entry);
    renderRow(entry);
  }
  pumpUploads();
  refreshSummary();
}

function pumpUploads() {
  while (uploading < UPLOAD_CONCURRENCY && uploadQueue.length) {
    const entry = uploadQueue.shift();
    uploading++;
    upload(entry).finally(() => {
      uploading--;
      pumpUploads();
      refreshSummary();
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
// O servidor baixa o arquivo direto do Drive; aqui só acompanhamos o progresso.

function addDriveLinks(text) {
  const links = text.split(/[\s,]+/).filter(Boolean);
  if (!links.length) return false;
  for (const url of links) {
    const entry = {
      localId: ++uid, name: 'Arquivo do Google Drive', size: 0, file: null, driveUrl: url,
      status: 'uploading', uploadPct: 0, serverId: null, meta: null,
      job: null, error: null, compareOpen: false, compareSrc: 'original', el: null, removed: false,
    };
    files.set(entry.localId, entry);
    uploadQueue.push(entry);
    renderRow(entry);
  }
  pumpUploads();
  refreshSummary();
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
    showEngine();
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
      if (!entry.removed) loadPeaks(entry);
      if (entry.removed) { if (entry.serverId) fetch(`${API}/api/files/${entry.serverId}`, { method: 'DELETE' }); }
      else if (entry.driveUrl) startJob(entry); // quem cola um link quer o arquivo convertido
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
  refreshSummary();
}

function clearAll() {
  for (const entry of [...files.values()]) removeEntry(entry);
}

// ---------- Conversão ----------

function isActive(entry) {
  return !!entry.job && (entry.job.status === 'queued' || entry.job.status === 'running');
}

function canConvert(entry) {
  if (entry.status !== 'ready' || isActive(entry)) return false;
  // Já convertido com estas mesmas opções: não refaz.
  return !(entry.job?.status === 'done' && entry.job.settingsKey === JSON.stringify(apiSettings()));
}

/** Endereço do áudio original para ouvir. */
const originalUrl = (entry) => entry.localUrl || (entry.serverId ? `${API}/api/files/${entry.serverId}/audio` : null);

async function startLocalJob(entry, plan, settingsNow, settingsKey) {
  const job = {
    id: `local-${++uid}`, local: true, settingsKey, status: 'queued', progress: 0, speed: null, error: null, plan,
    outputName: outputName(entry.name, plan.ext, settingsNow), outputSize: null, durationSec: entry.meta.duration,
  };
  if (entry.job?.url) URL.revokeObjectURL(entry.job.url);
  entry.job = job;
  entry.error = null;
  renderRow(entry);
  try {
    const blob = await local.convert({
      file: entry.file, plan,
      needPeaks: () => !entry.peaks,
      onPeaks: (p) => { entry.peaks = p; },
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
  } catch (err) {
    if (entry.removed) return;
    if (err instanceof LocalUnavailable) return startServerJob(entry, settingsNow, settingsKey);
    job.status = err.name === 'AbortError' ? 'cancelled' : 'error';
    job.error = err.message;
    renderRow(entry);
  }
}

function startJob(entry) {
  const settingsNow = apiSettings();
  const settingsKey = JSON.stringify(settingsNow);
  let plan = null;
  try { plan = planFromMeta(entry.meta, settingsNow); } catch { /* o servidor explica o erro */ }
  if (useLocal && entry.localUrl && plan && local.supports(plan)) return startLocalJob(entry, plan, settingsNow, settingsKey);
  return startServerJob(entry, settingsNow, settingsKey);
}

async function startServerJob(entry, settingsNow, settingsKey) {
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
    const res = await api(API + '/api/jobs', { method: 'POST', body: { fileId: entry.serverId, settings: settingsNow } });
    entry.job = { ...res.job, settingsKey };
    entry.error = null;
  } catch (err) {
    entry.job = null;
    entry.status = 'error';
    entry.error = err.message;
  }
  renderRow(entry);
  ensurePolling();
  refreshSummary();
}

function convertAll() {
  const targets = [...files.values()].filter(canConvert);
  for (const entry of targets) startJob(entry);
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
      entry.job = { ...res.job, settingsKey: entry.job.settingsKey };
    } catch (err) {
      entry.job = { ...entry.job, status: 'error', error: err.message };
    }
    renderRow(entry);
  }));
  refreshSummary();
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

// ---------- Renderização ----------

function computePlan(entry) {
  if (!entry.meta) return null;
  try {
    return { plan: planFromMeta(entry.meta, apiSettings()) };
  } catch (err) {
    return { error: err.message };
  }
}

function statusFor(entry) {
  if (entry.status === 'uploading' && entry.stage) return { text: entry.stage, bar: entry.uploadPct, cls: 'muted' };
  if (entry.status === 'uploading' && entry.driveUrl) {
    const done = entry.size ? pct(entry.uploadPct) : (entry.received ? fmtMB(entry.received) : '');
    return { text: entry.note || `Baixando do Drive… ${done}`, bar: entry.uploadPct, cls: entry.note ? 'warn' : 'muted' };
  }
  if (entry.status === 'uploading') {
    return { text: entry.note || `Enviando… ${pct(entry.uploadPct)}`, bar: entry.uploadPct, cls: entry.note ? 'warn' : 'muted' };
  }
  if (entry.status === 'error') return { text: entry.error, cls: 'err' };

  const job = entry.job;
  if (!job) {
    const planned = computePlan(entry);
    if (planned?.error) return { text: planned.error, cls: 'err' };
    const plan = planned?.plan;
    if (!plan) return { text: 'Pronto para converter', cls: 'muted' };
    const approx = plan.approximate ? '≈ ' : '';
    if (plan.targetMet === false) {
      return { text: `Saída ${approx}${fmtMB(plan.estimatedBytes)} · acima da meta`, cls: 'warn' };
    }
    return { text: `Pronto · saída ${approx}${fmtMB(plan.estimatedBytes)}`, cls: 'muted' };
  }

  switch (job.status) {
    case 'queued':
      return { text: 'Na fila', cls: 'muted' };
    case 'running': {
      const p = job.progress || 0;
      let text = `Convertendo ${pct(p)}`;
      if (job.speed) {
        text += ` · ${nf.format(job.speed)}×`;
        const remaining = job.durationSec * (1 - p) / job.speed;
        if (job.durationSec > 0 && remaining > 1) text += ` · restam ${fmtDur(remaining)}`;
      }
      return { text, bar: job.durationSec > 0 ? p : null, cls: '' };
    }
    case 'done': {
      const delta = (job.outputSize - entry.size) / entry.size;
      const pctChange = Math.round(Math.abs(delta) * 100);
      const change = pctChange === 0 ? '0%' : `${delta < 0 ? '−' : '+'}${nfInt.format(pctChange)}%`;
      return { text: `Concluído · ${fmtMB(job.outputSize)} (${change})`, cls: 'ok' };
    }
    case 'cancelled':
      return { text: 'Cancelado', cls: 'muted' };
    case 'error':
      return { text: job.error || 'Falha na conversão.', cls: 'err' };
    default:
      return { text: '', cls: '' };
  }
}

function notesFor(entry) {
  if (entry.job && entry.job.status === 'done') return entry.job.plan.notes || [];
  if (entry.job) return [];
  return computePlan(entry)?.plan?.notes || [];
}

function renderRow(entry) {
  if (entry.removed) return;
  if (!entry.el) {
    entry.el = el.rowTpl.content.firstElementChild.cloneNode(true);
    entry.el.dataset.id = entry.localId;
    bindRow(entry);
    el.list.append(entry.el);
  }
  const root = entry.el;
  const nameEl = root.querySelector('.name');
  nameEl.textContent = entry.name;
  nameEl.title = entry.name;
  root.querySelector('.meta').textContent = metaLine(entry);
  root.querySelector('.play').disabled = !originalUrl(entry) || entry.status === 'error';

  const st = statusFor(entry);
  const statusEl = root.querySelector('.status');
  statusEl.textContent = st.text;
  statusEl.className = `status ${st.cls || ''}`;

  const progress = root.querySelector('.progress');
  const bar = progress.firstElementChild;
  if (st.bar == null) {
    const show = entry.job && entry.job.status === 'running';
    progress.hidden = !show;
    progress.classList.toggle('indeterminate', show);
  } else {
    progress.hidden = false;
    progress.classList.remove('indeterminate');
    bar.style.width = `${Math.round(st.bar * 1000) / 10}%`;
  }
  if (entry.status === 'uploading') {
    progress.hidden = false;
    progress.classList.remove('indeterminate');
    bar.style.width = `${Math.round(entry.uploadPct * 1000) / 10}%`;
  }

  renderActions(entry);
  drawClip(entry);

  const notes = notesFor(entry);
  const notesEl = root.querySelector('.notes');
  notesEl.replaceChildren(...notes.map((n) => {
    const d = document.createElement('p');
    d.className = `note ${n.level === 'warn' ? 'warn' : ''}`;
    d.textContent = n.text;
    return d;
  }));
  notesEl.hidden = notes.length === 0;

  const compare = root.querySelector('.compare');
  compare.hidden = !(entry.compareOpen && entry.job?.status === 'done');
  if (!compare.hidden) renderCompareTable(entry);

  refreshSummary();
}

function renderActions(entry) {
  const key = `${entry.status}|${entry.job?.status || ''}|${entry.compareOpen}|${entry.job?.id || ''}`;
  if (entry.actionsKey === key) return;
  entry.actionsKey = key;
  // Nova conversão pronta: o player do "Convertido" passa a apontar para ela.
  if (entry.job?.status === 'done' && entry.compareSrc === 'converted') setCompareSrc(entry, 'converted');
  const actions = entry.el.querySelector('.actions');
  const nodes = [];
  if (entry.status === 'error' && (entry.driveUrl || entry.file) && entry.size <= MAX_UPLOAD) {
    const b = button('btn', 'Tentar de novo');
    b.addEventListener('click', () => retryEntry(entry));
    nodes.push(b);
  } else if (entry.job && (entry.job.status === 'queued' || entry.job.status === 'running')) {
    const b = button('btn', 'Cancelar');
    b.addEventListener('click', () => cancelJob(entry));
    nodes.push(b);
  } else if (entry.job?.status === 'done') {
    const listen = button('btn', entry.compareOpen ? 'Fechar' : 'Comparar', {
      'aria-pressed': String(entry.compareOpen),
    });
    listen.addEventListener('click', () => toggleCompare(entry));
    const a = document.createElement('a');
    a.className = 'btn solid';
    a.href = entry.job.url || `${API}/api/jobs/${entry.job.id}/download`;
    a.setAttribute('download', entry.job.outputName);
    a.textContent = 'Baixar';
    nodes.push(listen, a);
  } else if (entry.job && (entry.job.status === 'error' || entry.job.status === 'cancelled')) {
    const b = button('btn', 'Tentar de novo');
    b.addEventListener('click', () => startJob(entry));
    nodes.push(b);
  }
  actions.replaceChildren(...nodes);
}

function bindRow(entry) {
  entry.el.querySelector('.remove').addEventListener('click', () => removeEntry(entry));
  bindPlayer(entry);
  const compare = entry.el.querySelector('.compare');
  compare.querySelectorAll('[data-src]').forEach((b) => {
    b.addEventListener('click', () => setCompareSrc(entry, b.dataset.src));
  });
}

function toggleCompare(entry) {
  entry.compareOpen = !entry.compareOpen;
  renderRow(entry);
}

// ---------- Player e forma de onda ----------

const audioOf = (entry) => entry.el.querySelector('audio');
const lengthOf = (entry) => entry.meta?.duration || 0;

function loadPeaks(entry) {
  if (entry.localUrl) {
    local.requestPeaks(entry.file, (p) => { entry.peaks = p; drawClip(entry); });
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
  if (!audio.getAttribute('src')) setCompareSrc(entry, entry.compareSrc || 'original');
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
  el.alert.textContent = `O navegador não consegue tocar ${entry.name}, mas a conversão funciona normalmente.`;
  el.alert.hidden = false;
  setTimeout(() => { el.alert.hidden = true; }, 8000);
}

function seek(entry, sec) {
  const dur = lengthOf(entry);
  if (!originalUrl(entry) || !dur) return;
  entry.pos = Math.max(0, Math.min(dur, sec));
  const audio = audioOf(entry);
  if (!audio.getAttribute('src')) setCompareSrc(entry, entry.compareSrc || 'original');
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

function bindWaves() {
  const art = artPeaks(260);
  const paint = () => {
    drawWave(el.dropArt, { peaks: art, filled: 0.42, head: 0.42, gap: 2.5 });
    for (const entry of files.values()) drawClip(entry);
  };
  new ResizeObserver(paint).observe(el.work);
  paint();
}

// Alterna entre original e convertido mantendo a posição e o estado de reprodução.
function setCompareSrc(entry, which) {
  entry.compareSrc = which;
  const audio = audioOf(entry);
  const url = which === 'converted' && entry.job?.status === 'done'
    ? entry.job.url || `${API}/api/jobs/${entry.job.id}/audio`
    : originalUrl(entry);
  entry.el.querySelectorAll('[data-src]').forEach((b) => {
    b.setAttribute('aria-checked', String(b.dataset.src === entry.compareSrc));
  });
  if (audio.getAttribute('src') === url) return;
  entry.loading = true;
  audio.preload = 'metadata';
  audio.src = url;
  audio.load();
}

function renderCompareTable(entry) {
  const job = entry.job;
  const m = entry.meta;
  const p = job.plan;
  const dl = entry.el.querySelector('.compare-table');
  const inputExt = (entry.name.match(/\.([^.]+)$/)?.[1] || '?').toUpperCase();
  const rows = [
    ['Formato', inputExt, FORMATS[p.format].label],
    ['Codec', codecName(m), OUT_CODEC[p.format] || (p.lossless ? `PCM ${p.bitDepth || 16} bits` : FORMATS[p.format].label)],
    ['Taxa', m.lossless ? 'sem perda' : (m.sourceKbps ? `${Math.round(m.sourceKbps)} kbps` : '—'),
      p.bitrateKbps ? `${p.bitrateKbps} kbps` : 'sem perda'],
    ['Amostragem', m.sampleRate ? khz(m.sampleRate) : '—', p.sampleRate ? khz(p.sampleRate) : '—'],
    ['Canais', chText(m.channels), chText(p.channels)],
    ['Tamanho', fmtMB(entry.size), fmtMB(job.outputSize)],
  ];
  const head = [['', 'Original', 'Convertido']].map(([a, b, c]) => [a, b, c]);
  const nodes = [];
  for (const [label, a, b] of [...head, ...rows]) {
    const isHead = label === '' && a === 'Original';
    const dt = document.createElement('dt');
    dt.textContent = label;
    if (isHead) dt.className = 'head';
    const d1 = document.createElement('dd');
    d1.textContent = a;
    const d2 = document.createElement('dd');
    d2.textContent = b;
    if (isHead) { d1.className = 'head'; d2.className = 'head'; }
    nodes.push(dt, d1, d2);
  }
  dl.replaceChildren(...nodes);
}

function refreshRows() {
  for (const entry of files.values()) renderRow(entry);
  refreshSummary();
}

function refreshSummary() {
  const all = [...files.values()];
  const ready = all.filter(canConvert);
  const uploadingCount = all.filter((e) => e.status === 'uploading').length;

  el.listHead.hidden = all.length === 0;
  el.work.classList.toggle('has-files', all.length > 0);
  el.listCount.textContent = all.length === 1 ? '1 arquivo' : `${all.length} arquivos`;

  el.convert.disabled = ready.length === 0;
  const done = all.filter((e) => e.job?.status === 'done');
  const busy = all.some(isActive);
  el.convert.textContent = ready.length > 1 ? `Converter ${ready.length} arquivos`
    : ready.length ? 'Converter' : busy ? 'Convertendo…' : done.length ? 'Tudo convertido' : 'Converter';
  el.saveAll.hidden = done.length < 2;
  el.saveAll.textContent = `Baixar os ${done.length} prontos`;

  const planned = ready.map((e) => computePlan(e)?.plan).filter(Boolean);
  const total = planned.reduce((s, p) => s + p.estimatedBytes, 0);
  const warns = [...new Set(planned.flatMap((p) => p.notes.filter((n) => n.level === 'warn').map((n) => n.text)))].slice(0, 2);

  if (!all.length) {
    el.summary.replaceChildren();
    return;
  }
  const lines = [];
  if (planned.length) {
    const totalIn = ready.reduce((s, e) => s + e.size, 0);
    lines.push(`<div class="total"><span>Saída estimada</span><strong>${fmtMB(total)}</strong></div>`);
    lines.push(`<div class="sub">Entrada ${fmtMB(totalIn)} · ${planned.length} ${planned.length === 1 ? 'arquivo pronto' : 'arquivos prontos'}</div>`);
  } else if (uploadingCount) {
    lines.push(`<div class="total"><span>Recebendo ${uploadingCount} ${uploadingCount === 1 ? 'arquivo' : 'arquivos'}…</span></div>`);
  }
  for (const w of warns) {
    const safe = w.replace(/&/g, '&amp;').replace(/</g, '&lt;');
    lines.push(`<p class="warn-line">${safe}</p>`);
  }
  el.summary.innerHTML = lines.join('');
}

function metaLine(entry) {
  const m = entry.meta;
  if (!m) {
    return [entry.name.match(/\.([^.]+)$/)?.[1]?.toUpperCase(), entry.size ? fmtSize(entry.size) : null].filter(Boolean).join(' · ');
  }
  const parts = [
    codecName(m),
    m.sampleRate ? khz(m.sampleRate) : null,
    chText(m.channels),
    m.lossless ? 'sem perda' : (m.sourceKbps ? `${Math.round(m.sourceKbps)} kbps` : null),
    fmtDur(m.duration),
    fmtSize(entry.size),
  ];
  return parts.filter(Boolean).join(' · ');
}

// ---------- Utilitários ----------

function pct(x) {
  return `${Math.round((x || 0) * 100)}%`;
}

function fmtDur(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '—';
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h} h ${String(m).padStart(2, '0')} min`;
  if (m > 0) return `${m}:${String(r).padStart(2, '0')}`;
  return `${r} s`;
}

function fmtSize(bytes) {
  return fmtMB(bytes);
}

function khz(hz) {
  return `${nf.format(hz / 1000)} kHz`;
}

function chText(n) {
  if (n === 1) return 'mono';
  if (n === 2) return 'estéreo';
  return `${n} canais`;
}

function codecName(m) {
  if (!m) return '—';
  if (m.codec?.startsWith('pcm_')) return `PCM ${m.bitDepth || 16} bits`;
  return CODEC_NAMES[m.codec] || (m.codec || '').toUpperCase();
}

// ---------- Eventos gerais ----------

function bindDrop() {
  let depth = 0;
  const on = (v) => el.drop.classList.toggle('over', v);
  el.input.addEventListener('change', () => {
    addFiles(el.input.files);
    el.input.value = '';
  });
  el.drop.addEventListener('dragenter', (e) => { e.preventDefault(); depth++; on(true); });
  el.drop.addEventListener('dragover', (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
  el.drop.addEventListener('dragleave', () => { depth = Math.max(0, depth - 1); if (!depth) on(false); });
  el.drop.addEventListener('drop', (e) => {
    e.preventDefault();
    depth = 0;
    on(false);
    addFiles(e.dataTransfer.files);
  });
  // Solta fora da área também conta, e evita que o navegador abra o arquivo.
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    if (!el.drop.contains(e.target)) addFiles(e.dataTransfer.files);
  });
}

let serverHealth = null;
function showEngine() {
  const ok = useLocal || serverHealth?.ok;
  el.engine.classList.toggle('ok', !!ok);
  el.engine.classList.toggle('err', !ok && !!serverHealth);
  if (engineStatus) el.engineText.textContent = engineStatus;
  else if (useLocal) el.engineText.textContent = 'Converte no seu navegador';
  else if (ok) el.engineText.textContent = `FFmpeg ${serverHealth.version} · ${onThisMachine ? 'processamento local' : 'servidor pronto'}`;
  else if (serverHealth) el.engineText.textContent = serverHealth.error;
  const tagline = $('#tagline');
  if (useLocal) tagline.textContent = 'A conversão roda no seu navegador. Links do Drive (e a saída em Opus) passam pelo servidor e são apagados depois. Os originais nunca são alterados.';
  else if (!onThisMachine) tagline.textContent = 'Os arquivos vão para o servidor só para converter e são apagados em até 6 horas. Os originais nunca são alterados.';
}

async function checkEngine() {
  showEngine();
  try {
    serverHealth = await api(API + '/api/health'); // também acorda o servidor, para o Drive responder rápido
  } catch (err) {
    serverHealth = { ok: false, error: err.message || 'FFmpeg indisponível' };
  }
  showEngine();
}

function init() {
  bindPanel();
  bindDrop();
  bindWaves();
  renderPanel();
  el.convert.addEventListener('click', convertAll);
  el.clearAll.addEventListener('click', clearAll);
  el.saveAll.addEventListener('click', async () => {
    for (const a of el.list.querySelectorAll('a[download]')) {
      a.click();
      await new Promise((r) => setTimeout(r, 400)); // o navegador descarta downloads disparados juntos
    }
  });
  el.driveForm.addEventListener('submit', (e) => {
    e.preventDefault();
    if (addDriveLinks(el.driveUrl.value)) el.driveUrl.value = '';
    else el.driveUrl.focus();
  });
  checkEngine();
  refreshSummary();
}

init();
