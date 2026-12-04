import { FORMATS, QUALITIES, planFromMeta, quantizeKbps, fmtMB } from '/shared/planner.js';

const $ = (sel) => document.querySelector(sel);
// Endereço do backend: vazio quando a interface é servida pelo próprio servidor.
const API = (window.APP_CONFIG && window.APP_CONFIG.apiBase) || '';
const nf = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 1 });
const nfInt = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 0 });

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
  drop: $('#drop'),
  input: $('#fileInput'),
  list: $('#files'),
  listHead: $('#listHead'),
  listCount: $('#listCount'),
  clearAll: $('#clearAll'),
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

function upload(entry) {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', API + '/api/files');
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(entry.name));
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable) {
        entry.uploadPct = ev.loaded / ev.total;
        renderRow(entry);
      }
    };
    xhr.onload = () => {
      let body = {};
      try { body = JSON.parse(xhr.responseText); } catch { /* resposta vazia */ }
      if (xhr.status === 201) {
        entry.serverId = body.file.id;
        entry.meta = body.file.meta;
        entry.status = 'ready';
        if (entry.removed) fetch(`${API}/api/files/${entry.serverId}`, { method: 'DELETE' });
      } else {
        entry.status = 'error';
        entry.error = body.error || `Falha no envio (${xhr.status}).`;
      }
      renderRow(entry);
      resolve();
    };
    xhr.onerror = () => {
      entry.status = 'error';
      entry.error = 'A conexão com o servidor foi perdida durante o envio.';
      renderRow(entry);
      resolve();
    };
    xhr.send(entry.file);
  });
}

async function removeEntry(entry) {
  entry.removed = true;
  files.delete(entry.localId);
  entry.el?.remove();
  if (entry.serverId) {
    fetch(`${API}/api/files/${entry.serverId}`, { method: 'DELETE' }).catch(() => {});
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
  return entry.status === 'ready' && !isActive(entry);
}

async function startJob(entry) {
  try {
    const res = await api(API + '/api/jobs', { method: 'POST', body: { fileId: entry.serverId, settings: apiSettings() } });
    entry.job = res.job;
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
  const active = [...files.values()].filter(isActive);
  if (!active.length) {
    clearInterval(pollTimer);
    pollTimer = null;
    return;
  }
  await Promise.all(active.map(async (entry) => {
    try {
      const res = await api(`${API}/api/jobs/${entry.job.id}`);
      entry.job = res.job;
    } catch (err) {
      entry.job = { ...entry.job, status: 'error', error: err.message };
    }
    renderRow(entry);
  }));
  refreshSummary();
}

async function cancelJob(entry) {
  if (!entry.job) return;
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
  if (entry.status === 'uploading') {
    return { text: `Enviando… ${pct(entry.uploadPct)}`, bar: entry.uploadPct, cls: 'muted' };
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
  const actions = entry.el.querySelector('.actions');
  const nodes = [];
  if (entry.job && (entry.job.status === 'queued' || entry.job.status === 'running')) {
    const b = button('btn', 'Cancelar');
    b.addEventListener('click', () => cancelJob(entry));
    nodes.push(b);
  } else if (entry.job?.status === 'done') {
    const listen = button('btn', entry.compareOpen ? 'Fechar comparação' : 'Comparar', {
      'aria-pressed': String(entry.compareOpen),
    });
    listen.addEventListener('click', () => toggleCompare(entry));
    const a = document.createElement('a');
    a.className = 'btn solid';
    a.href = `${API}/api/jobs/${entry.job.id}/download`;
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
  const compare = entry.el.querySelector('.compare');
  compare.querySelectorAll('[data-src]').forEach((b) => {
    b.addEventListener('click', () => setCompareSrc(entry, b.dataset.src));
  });
}

function toggleCompare(entry) {
  entry.compareOpen = !entry.compareOpen;
  if (entry.compareOpen) {
    setCompareSrc(entry, entry.compareSrc || 'original', { silent: true });
  } else {
    const audio = entry.el.querySelector('audio');
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
  }
  renderRow(entry);
}

// Alterna entre original e convertido mantendo a posição e o estado de reprodução.
function setCompareSrc(entry, which) {
  entry.compareSrc = which;
  const audio = entry.el.querySelector('audio');
  const t = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
  const playing = !audio.paused && !audio.ended;
  const url = which === 'converted' && entry.job?.status === 'done'
    ? `${API}/api/jobs/${entry.job.id}/audio`
    : `${API}/api/files/${entry.serverId}/audio`;
  entry.el.querySelectorAll('[data-src]').forEach((b) => {
    b.setAttribute('aria-checked', String(b.dataset.src === entry.compareSrc));
  });
  if (audio.getAttribute('src') === url) return;
  audio.addEventListener('loadedmetadata', function restore() {
    if (t > 0 && Number.isFinite(audio.duration)) audio.currentTime = Math.min(t, audio.duration);
    if (playing) audio.play().catch(() => {});
  }, { once: true });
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
  el.listCount.textContent = all.length === 1 ? '1 arquivo' : `${all.length} arquivos`;

  el.convert.disabled = ready.length === 0;
  el.convert.textContent = ready.length > 1 ? `Converter ${ready.length} arquivos` : 'Converter';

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
    lines.push(`<div class="total"><span>Enviando ${uploadingCount} ${uploadingCount === 1 ? 'arquivo' : 'arquivos'}…</span></div>`);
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
    return [entry.name.match(/\.([^.]+)$/)?.[1]?.toUpperCase(), fmtSize(entry.size)].filter(Boolean).join(' · ');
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

async function checkEngine() {
  try {
    const h = await api(API + '/api/health');
    el.engine.classList.add('ok');
    el.engineText.textContent = `FFmpeg ${h.version} · processamento local`;
  } catch (err) {
    el.engine.classList.add('err');
    el.engineText.textContent = err.message || 'FFmpeg indisponível';
  }
}

function init() {
  bindPanel();
  bindDrop();
  renderPanel();
  el.convert.addEventListener('click', convertAll);
  el.clearAll.addEventListener('click', clearAll);
  checkEngine();
  refreshSummary();
}

init();
