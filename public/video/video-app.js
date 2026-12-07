import { Engine, EngineError } from './engine.js';
import { probeMedia, extractPcm, probeKeyframes, runSync, exportTake, convertVideo, CONVERT_FORMATS, fmtClock } from './pipeline.js';
import { planTakes, detectPauses } from './planner-cuts.js';
import { makeZip } from './zip.js';

const $ = (id) => document.getElementById(id);
const engine = new Engine({ onStatus: (t) => setNote(t) });

const COPYABLE = new Set(['h264', 'hevc', 'av1', 'vp9', 'mpeg4']);
const S = { video: null, good: null, sync: null, plan: null, busy: false, cancelled: false, results: [], urls: [] };

function setNote(t) { const n = $('engineNote'); n.hidden = !t; n.textContent = t || ''; }
function showAlert(msg) { const a = $('alert'); a.hidden = !msg; a.textContent = msg || ''; if (msg) a.scrollIntoView({ block: 'nearest' }); }
function human(err) {
  if (err instanceof EngineError) return err.message;
  return String(err?.message || err);
}
function safeName(s) { return s.replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N} ._-]+/gu, ' ').replace(/\s+/g, ' ').trim() || 'video'; }
function sizeText(b) { return b > 1e9 ? (b / 1e9).toFixed(2) + ' GB' : (b / 1e6).toFixed(1) + ' MB'; }
function setProgress(barId, f) { const b = $(barId); b.hidden = f == null; if (f != null) b.firstElementChild.style.width = Math.round(Math.max(0, Math.min(1, f)) * 100) + '%'; }
function revokeAll() { S.urls.forEach((u) => URL.revokeObjectURL(u)); S.urls = []; }
function blobUrl(bytes, type) { const u = URL.createObjectURL(new Blob([bytes], { type })); S.urls.push(u); return u; }

// ------------------------------------------------------------------ abas
function selectTab(cut) {
  $('tabCut').setAttribute('aria-selected', String(cut));
  $('tabConv').setAttribute('aria-selected', String(!cut));
  $('paneCut').hidden = !cut;
  $('paneConv').hidden = cut;
  showAlert('');
}
$('tabCut').onclick = () => selectTab(true);
$('tabConv').onclick = () => selectTab(false);

// ------------------------------------------------------------------ escolha de arquivos
function bindDrop(dropId, inputId, onFile) {
  const drop = $(dropId); const input = $(inputId);
  input.addEventListener('change', () => { if (input.files[0]) onFile(input.files[0]); input.value = ''; });
  ['dragenter', 'dragover'].forEach((e) => drop.addEventListener(e, (ev) => { ev.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((e) => drop.addEventListener(e, (ev) => { ev.preventDefault(); drop.classList.remove('over'); }));
  drop.addEventListener('drop', (ev) => { const f = ev.dataTransfer?.files?.[0]; if (f) onFile(f); });
}

function resetResults() {
  revokeAll();
  S.sync = null; S.plan = null; S.results = [];
  $('syncCard').hidden = true; $('planCard').hidden = true; $('previewVideo').hidden = true; $('previewVideo').removeAttribute('src');
  $('confirmSync').checked = false; $('nudge').value = '0'; $('zipAll').hidden = true; $('takesList').replaceChildren();
  setProgress('prog', null); $('progText').textContent = '';
}

function updateAnalyze() { $('analyze').disabled = S.busy || !S.video; }

bindDrop('dropVideo', 'videoInput', (f) => {
  S.video = { file: f }; resetResults(); showAlert('');
  $('videoName').textContent = f.name; $('videoMeta').textContent = sizeText(f.size);
  $('dropVideo').classList.add('has'); updateAnalyze();
});
bindDrop('dropGood', 'goodInput', (f) => {
  S.good = { file: f }; resetResults(); showAlert('');
  $('goodName').textContent = f.name; $('goodMeta').textContent = sizeText(f.size);
  $('dropGood').classList.add('has'); updateAnalyze();
});

// ------------------------------------------------------------------ análise
function setBusy(b) {
  S.busy = b;
  $('cancel').hidden = !b; updateAnalyze();
  $('generate').disabled = b; $('preview').disabled = b;
}

$('cancel').onclick = () => { S.cancelled = true; engine.cancel(); };

function readTakeLimits() {
  let min = Number($('minTake').value) || 40; let max = Number($('maxTake').value) || 90;
  min = Math.max(10, Math.min(300, min)); max = Math.max(min + 10, Math.min(600, max));
  $('minTake').value = min; $('maxTake').value = max;
  return { min, max };
}

$('analyze').onclick = async () => {
  showAlert(''); resetResults(); S.cancelled = false; setBusy(true);
  const say = (t, f) => { $('progText').textContent = t; if (f != null) setProgress('prog', f); };
  try {
    const doCut = $('doCut').checked;
    if (!doCut && !S.good) throw new Error('Nada para fazer: ative "Cortar em takes" ou escolha um áudio bom para sincronizar.');
    const { min, max } = readTakeLimits();
    say('Lendo o vídeo…', 0.02);
    const vinfo = await probeMedia(engine, S.video.file);
    if (!vinfo.hasVideo) throw new Error('Esse arquivo não tem imagem. Escolha um vídeo.');
    S.video.info = vinfo;
    let ginfo = null;
    if (S.good) {
      say('Lendo o áudio bom…', 0.05);
      ginfo = await probeMedia(engine, S.good.file);
      if (!ginfo.hasAudio) throw new Error('O arquivo de áudio bom não tem trilha de áudio.');
      S.good.info = ginfo;
    }
    let vpcm = null;
    if (vinfo.hasAudio && (S.good || doCut)) {
      say('Extraindo o áudio do vídeo…', 0.1);
      vpcm = await extractPcm(engine, S.video.file, { duration: vinfo.duration, onProgress: (f) => setProgress('prog', 0.1 + 0.1 * f) });
    }
    if (S.good) {
      if (!vpcm) throw new Error('O vídeo não tem áudio para comparar com o áudio bom.');
      say('Extraindo o áudio bom…', 0.2);
      const gpcm = await extractPcm(engine, S.good.file, { duration: ginfo.duration, onProgress: (f) => setProgress('prog', 0.2 + 0.2 * f) });
      const res = await runSync(gpcm, vpcm, { onProgress: (f, t) => say(t, 0.4 + 0.4 * f) });
      S.sync = res;
    }
    let keyframes = []; let pauses = [];
    if (doCut) {
      say('Procurando os melhores pontos de corte…', 0.85);
      keyframes = await probeKeyframes(engine, S.video.file);
      if (vpcm) pauses = detectPauses(vpcm, 8000);
      S.plan = planTakes(vinfo.duration, { pauses, keyframes, min, max });
    } else {
      S.plan = { takes: [{ start: 0, end: vinfo.duration, reencode: false }], mode: 'unico' };
    }
    S.keyframes = keyframes;
    say('Análise concluída.', 1);
    renderSync(); renderPlan();
  } catch (err) {
    if (S.cancelled) { $('progText').textContent = 'Cancelado.'; setProgress('prog', null); }
    else { showAlert(human(err)); setProgress('prog', null); $('progText').textContent = ''; }
  } finally {
    setBusy(false);
  }
};

// ------------------------------------------------------------------ sincronia
function effectiveSync() {
  if (!S.sync) return null;
  return { offsetSec: S.sync.offsetSec + (Number($('nudge').value) || 0) / 1000, rate: S.sync.rate };
}

function renderSync() {
  const r = S.sync;
  $('syncCard').hidden = !r;
  if (!r) { updateGenerate(); return; }
  const badge = $('syncBadge');
  const label = { alta: 'Confiança alta', media: 'Confiança média', baixa: 'Confiança baixa' }[r.confidence];
  badge.className = 'badge ' + r.confidence; badge.textContent = label;
  const vdur = S.video.info.duration;
  const start = Math.max(0, r.offsetSec); const end = r.offsetSec + r.rate * vdur;
  let txt = `O vídeo começa em ${fmtClock(r.offsetSec, 2)} do áudio bom (de ${fmtClock(start, 1)} até ${fmtClock(end, 1)}, ${(r.coverage * 100).toFixed(0)}% do vídeo coberto).`;
  if (r.method === 'deriva') txt += ` Detectei deriva de relógio de ${Math.abs(r.driftMs).toFixed(0)} ms ao longo do vídeo e vou corrigir a velocidade do áudio.`;
  else txt += ' Alinhamento constante, sem deriva.';
  $('syncText').textContent = txt;
  const ul = $('syncNotes'); ul.replaceChildren();
  const notes = [...r.notes];
  if (r.confidence === 'baixa') notes.unshift('Não tenho certeza. Ouça a prévia com atenção antes de continuar.');
  notes.forEach((n) => { const li = document.createElement('li'); li.textContent = n; ul.append(li); });
  $('confirmRow').hidden = false;
  updateGenerate();
}

function updateGenerate() {
  const needs = !!S.sync;
  $('generate').disabled = S.busy || !S.plan || (needs && !$('confirmSync').checked);
}
$('confirmSync').onchange = updateGenerate;
$('nudge').onchange = () => { $('confirmSync').checked = false; updateGenerate(); };

$('preview').onclick = async () => {
  showAlert(''); S.cancelled = false; setBusy(true);
  $('progText').textContent = 'Gerando a prévia…'; setProgress('prog', 0);
  try {
    const dur = S.video.info.duration; const r = S.sync;
    const mid = Math.max(0, Math.min(dur - 12, (r.coverStart + r.coverEnd) / 2 - 6));
    const kf = (S.keyframes || []).find((t) => t >= mid) ?? null;
    const start = kf != null && kf + 12 <= dur ? kf : mid;
    const take = { start, end: Math.min(dur, start + 12), reencode: !(kf != null && kf + 12 <= dur) };
    const bytes = await exportTake(engine, S.video.file, S.good.file, take, effectiveSync(), {
      onProgress: (f) => setProgress('prog', f), canCopyVideo: COPYABLE.has(S.video.info.vcodec),
    });
    const v = $('previewVideo');
    if (v.src) URL.revokeObjectURL(v.src);
    v.src = blobUrl(bytes, 'video/mp4'); v.hidden = false; v.play().catch(() => {});
    $('progText').textContent = 'Prévia pronta: confira se a boca e o som estão juntos.';
  } catch (err) {
    if (!S.cancelled) showAlert(human(err));
  } finally { setProgress('prog', null); setBusy(false); updateGenerate(); }
};

// ------------------------------------------------------------------ plano e geração
function renderPlan() {
  const p = S.plan; $('planCard').hidden = !p;
  if (!p) return;
  const modeText = { 'quadros-chave': 'Cortes em quadros-chave: rápidos e sem perda de qualidade.', exato: 'Este vídeo quase não tem quadros-chave; os cortes serão exatos, mas precisam recodificar a imagem (mais lento).', unico: 'O vídeo cabe em um único take.', nenhum: '' }[p.mode];
  const lossy = !COPYABLE.has(S.video.info.vcodec);
  $('planInfo').textContent = `${p.takes.length} ${p.takes.length === 1 ? 'take' : 'takes'}. ${modeText}${lossy ? ' O formato de imagem deste vídeo será recodificado para MP4.' : ''}`;
  const ol = $('takesList'); ol.replaceChildren();
  p.takes.forEach((t, i) => {
    const li = document.createElement('li'); li.dataset.i = i;
    const left = document.createElement('div');
    const n = document.createElement('div'); n.className = 't-name'; n.textContent = `Take ${String(i + 1).padStart(2, '0')}`;
    const m = document.createElement('div'); m.className = 't-meta'; m.textContent = `${fmtClock(t.start, 1)} – ${fmtClock(t.end, 1)} · ${fmtClock(t.end - t.start, 1)}`;
    left.append(n, m);
    const right = document.createElement('div'); right.className = 't-right';
    const st = document.createElement('div'); st.className = 't-state'; st.textContent = 'Aguardando';
    const bar = document.createElement('div'); bar.className = 't-bar'; bar.append(document.createElement('span'));
    li.append(left, right, st, bar); ol.append(li);
  });
  $('generate').textContent = S.sync ? 'Gerar com áudio sincronizado' : 'Gerar takes';
  updateGenerate();
}

$('generate').onclick = async () => {
  showAlert(''); S.cancelled = false; setBusy(true); S.results = []; $('zipAll').hidden = true;
  const base = safeName(S.video.file.name);
  const sync = effectiveSync();
  const items = $('takesList').children;
  const pad = String(S.plan.takes.length).length < 2 ? 2 : String(S.plan.takes.length).length;
  let failed = 0;
  try {
    for (let i = 0; i < S.plan.takes.length; i++) {
      if (S.cancelled) break;
      const t = S.plan.takes[i]; const li = items[i];
      const st = li.querySelector('.t-state'); const bar = li.querySelector('.t-bar span');
      li.classList.remove('err'); st.textContent = 'Gerando…'; bar.style.width = '0%';
      const inCover = !S.sync || (t.end > S.sync.coverStart && t.start < S.sync.coverEnd);
      try {
        const bytes = await exportTake(engine, S.video.file, S.good && inCover ? S.good.file : null, t, sync, {
          onProgress: (f) => { bar.style.width = Math.round(f * 100) + '%'; }, canCopyVideo: COPYABLE.has(S.video.info.vcodec),
        });
        const name = `${base} - ${S.plan.takes.length > 1 ? 'take ' + String(i + 1).padStart(pad, '0') : 'sincronizado'}.mp4`;
        S.results.push({ name, bytes });
        bar.style.width = '100%';
        st.textContent = `Pronto · ${sizeText(bytes.length)}${S.sync && !inCover ? ' · fora do áudio bom (som da câmera)' : ''}`;
        const a = document.createElement('a'); a.className = 'dl'; a.textContent = 'Baixar'; a.href = blobUrl(bytes, 'video/mp4'); a.download = name;
        const right = li.querySelector('.t-right'); right.replaceChildren(a);
      } catch (err) {
        if (S.cancelled) break;
        failed++; li.classList.add('err'); st.textContent = human(err).split('\n')[0];
        if (err instanceof EngineError && err.code === 'memory') break;
      }
    }
  } finally {
    setBusy(false); updateGenerate();
    if (S.cancelled) showAlert('Cancelado. Os takes já gerados continuam disponíveis para download.');
    else if (failed) showAlert(`${failed} take(s) falharam. Os demais estão prontos.`);
    if (S.results.length > 1) $('zipAll').hidden = false;
  }
};

$('zipAll').onclick = () => {
  const zip = makeZip(S.results.map((r) => ({ name: r.name, data: r.bytes })));
  const a = document.createElement('a'); a.href = blobUrl(zip, 'application/zip'); a.download = `${safeName(S.video.file.name)} - takes.zip`;
  document.body.append(a); a.click(); a.remove();
};

// ------------------------------------------------------------------ conversor
const conv = { file: null, info: null, format: 'mp4', quality: 'media', height: 0 };
function chips(id, items, key, onPick) {
  const box = $(id);
  items.forEach(([val, label]) => {
    const b = document.createElement('button'); b.type = 'button'; b.setAttribute('role', 'radio'); b.textContent = label;
    b.onclick = () => { conv[key] = val; [...box.children].forEach((c) => c.setAttribute('aria-checked', String(c === b))); onPick?.(); };
    b.setAttribute('aria-checked', String(conv[key] === val)); box.append(b);
  });
}
chips('convFormats', Object.entries(CONVERT_FORMATS).map(([k, v]) => [k, v.label]), 'format');
chips('convQuality', [['alta', 'Alta'], ['media', 'Equilibrada'], ['baixa', 'Menor arquivo']], 'quality');
chips('convHeight', [[0, 'Original'], [1080, '1080p'], [720, '720p'], [480, '480p']], 'height');

bindDrop('dropConv', 'convInput', (f) => {
  conv.file = f; $('convName').textContent = f.name; $('convMeta').textContent = sizeText(f.size);
  $('dropConv').classList.add('has'); $('convResult').replaceChildren(); $('convert').disabled = false; showAlert('');
});

$('convCancel').onclick = () => { S.cancelled = true; engine.cancel(); };
$('convert').onclick = async () => {
  showAlert(''); S.cancelled = false; $('convert').disabled = true; $('convCancel').hidden = false; $('convResult').replaceChildren();
  $('convText').textContent = 'Lendo o vídeo…'; setProgress('convProg', 0);
  try {
    if (conv.file.size > 1.5e9) throw new Error('Este arquivo é grande demais para converter no navegador (limite prático ~1,5 GB). Use um computador com mais memória ou corte o vídeo antes.');
    const info = await probeMedia(engine, conv.file);
    if (!info.hasVideo) throw new Error('Esse arquivo não tem imagem. Para áudio, use a aba Áudio.');
    $('convText').textContent = 'Convertendo… (vídeos longos levam um tempo; mantenha esta aba aberta)';
    const bytes = await convertVideo(engine, conv.file, { format: conv.format, quality: conv.quality, height: conv.height }, {
      duration: info.duration, onProgress: (f) => setProgress('convProg', f),
    });
    const ext = CONVERT_FORMATS[conv.format].ext;
    const name = `${safeName(conv.file.name)}.${ext}`;
    const a = document.createElement('a'); a.className = 'secondary'; a.textContent = `Baixar ${name} (${sizeText(bytes.length)})`;
    a.href = blobUrl(bytes, ext === 'webm' ? 'video/webm' : 'video/mp4'); a.download = name;
    $('convResult').replaceChildren(a); $('convText').textContent = 'Pronto.';
  } catch (err) {
    if (S.cancelled) $('convText').textContent = 'Cancelado.'; else { showAlert(human(err)); $('convText').textContent = ''; }
  } finally { setProgress('convProg', null); $('convCancel').hidden = true; $('convert').disabled = !conv.file; }
};

// cabeçalho de segurança: o motor só é baixado quando precisar (primeira análise/conversão).
if (!window.isSecureContext && location.hostname !== 'localhost') setNote('Aviso: abra esta página por https para o processamento funcionar.');
