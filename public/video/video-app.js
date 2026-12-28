import { Engine, EngineError } from './engine.js';
import { probeMedia, extractPcm, probeKeyframes, runSync, exportTake, convertVideo, CONVERT_FORMATS, fmtClock, canCopyFor, canRemux } from './pipeline.js';
import { planTakes, detectPauses } from './planner-cuts.js';
import { makeZip } from './zip.js';
import { sentenceEnds, segmentsInRange, toVideoTimeline, describeTake, slugify, hookStarts } from './transcript.js';
import { transcribeAudio, SAMPLE_RATE } from './transcribe-core.js';
import { createTranscriber } from './transcribe-client.js';
import { bindDriveForm } from './drive-link.js';
import { createMonitor } from './monitor.js';
import { createTimeline } from './timeline.js';
import { pcmPeaks } from '/wave.js';

const $ = (id) => document.getElementById(id);
const engine = new Engine({ onStatus: (t) => setNote(t) });

const S = { video: null, good: null, sync: null, plan: null, busy: false, cancelled: false, results: [], urls: [] };

function setNote(t) { const n = $('engineNote'); n.hidden = !t; n.textContent = t || ''; }
function showAlert(msg) { const a = $('alert'); a.hidden = !msg; a.textContent = msg || ''; if (msg) a.scrollIntoView({ block: 'nearest' }); }
function human(err) {
  if (err instanceof EngineError) return err.message;
  return String(err?.message || err);
}
function safeName(s) { return s.replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N} ._-]+/gu, ' ').replace(/\s+/g, ' ').trim() || 'video'; }
function sizeText(b) { return (b > 1e9 ? (b / 1e9).toFixed(2) + ' GB' : (b / 1e6).toFixed(1) + ' MB').replace('.', ','); }
function setProgress(barId, f) { const b = $(barId); b.hidden = f == null; if (f != null) b.firstElementChild.style.width = Math.round(Math.max(0, Math.min(1, f)) * 100) + '%'; }
function revokeAll() { S.urls.forEach((u) => URL.revokeObjectURL(u)); S.urls = []; }
function blobUrl(bytes, type) { const u = URL.createObjectURL(new Blob([bytes], { type })); S.urls.push(u); return u; }

// ------------------------------------------------------------------ abas
function selectTab(cut) {
  $('tabCut').setAttribute('aria-selected', String(cut));
  $('tabConv').setAttribute('aria-selected', String(!cut));
  $('paneCut').hidden = !cut;
  $('paneConv').hidden = cut;
  (cut ? monConv : monCut).pause();
  showAlert('');
}
$('tabCut').onclick = () => selectTab(true);
$('tabConv').onclick = () => selectTab(false);

// ------------------------------------------------------------------ monitor e linha do tempo
const monCut = createMonitor($('monCut'), { onTime: (t) => timeline.setTime(t, !monCut.video.paused) });
const monConv = createMonitor($('monConv'));
const timeline = createTimeline($('timeline'), { onSeek: (t) => monCut.seek(t), onTake: (i) => showTake(i) });
monCut.video.addEventListener('loadedmetadata', () => timeline.setDuration(monCut.video.duration));

function showTake(i) {
  const t = S.plan?.takes[i];
  if (!t) return;
  if (!monCut.playable) return showAlert('Este navegador não reproduz esse formato. Gere o take para assistir.');
  monCut.playRange(t.start, t.end);
  $('monCut').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

// Barra de espaço toca e pausa, como nos editores.
document.addEventListener('keydown', (e) => {
  if (e.code !== 'Space' || e.target.closest('input, button, a, summary, video, label')) return;
  const mon = $('paneCut').hidden ? monConv : monCut;
  if (mon.playable) { e.preventDefault(); mon.toggle(); }
});

// ------------------------------------------------------------------ escolha de arquivos
function bindDrop(dropId, inputId, onFile) {
  const input = $(inputId);
  input.addEventListener('change', () => { if (input.files[0]) onFile(input.files[0]); input.value = ''; });
  const empty = document.querySelector(`.monitor-empty[for="${inputId}"]`); // a tela vazia também recebe arquivos
  for (const drop of [$(dropId), empty].filter(Boolean)) {
  ['dragenter', 'dragover'].forEach((e) => drop.addEventListener(e, (ev) => { ev.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((e) => drop.addEventListener(e, (ev) => { ev.preventDefault(); drop.classList.remove('over'); }));
  drop.addEventListener('drop', (ev) => { const f = ev.dataTransfer?.files?.[0]; if (f) onFile(f); });
  }
}

function resetResults() {
  revokeAll();
  S.sync = null; S.plan = null; S.results = []; S.transcript = null;
  $('syncCard').hidden = true; $('planCard').hidden = true; $('previewVideo').hidden = true; $('previewVideo').removeAttribute('src');
  $('confirmSync').checked = false; $('nudge').value = '0'; $('zipAll').hidden = true; $('takesList').replaceChildren();
  setProgress('prog', null); $('progText').textContent = '';
  timeline.setTakes([]); timeline.setGood(null);
}

function updateAnalyze() {
  // Depois da análise, o próximo passo é gerar: o botão principal muda.
  $('generate').hidden = !S.plan; $('analyze').textContent = S.plan ? 'Analisar de novo' : 'Analisar';
  $('analyze').className = S.plan ? 'ghost' : 'primary';
  $('analyze').hidden = S.busy && !!S.plan;
  $('analyze').disabled = S.busy || !S.video || !!driveVideo?.busy || !!driveGood?.busy;
}

let modeTouched = false;
let driveVideo = null; let driveGood = null; // downloads do Drive em andamento

function setVideo(f) {
  S.video = { file: f }; resetResults(); showAlert('');
  $('videoName').textContent = f.name; $('videoMeta').textContent = sizeText(f.size);
  timeline.load(monCut.load(f));
  $('dropVideo').classList.add('has'); updateAnalyze();
}
function setGood(f) {
  S.good = { file: f }; resetResults(); showAlert('');
  $('goodName').textContent = f.name; $('goodMeta').textContent = sizeText(f.size);
  $('dropGood').classList.add('has');
  // Quem traz um áudio bom normalmente quer só trocar o som; a escolha da pessoa sempre vale.
  if (!modeTouched) { document.querySelector('input[name="cutMode"][value="nenhum"]').checked = true; updateCutUI(); }
  updateAnalyze();
}
// Escolher um arquivo do aparelho cancela o download do Drive daquele campo.
bindDrop('dropVideo', 'videoInput', (f) => { driveVideo.cancel(); setVideo(f); });
bindDrop('dropGood', 'goodInput', (f) => { driveGood.cancel(); setGood(f); });
const driveOpts = {
  onError: showAlert, onChange: updateAnalyze,
  canStart: () => { if (S.busy) showAlert('Espere terminar ou cancele antes de trocar o arquivo.'); return !S.busy; },
};
driveVideo = bindDriveForm($('driveVideo'), { ...driveOpts, onFile: setVideo });
driveGood = bindDriveForm($('driveGood'), { ...driveOpts, onFile: setGood });

// ------------------------------------------------------------------ análise
function setBusy(b) {
  S.busy = b;
  $('cancel').hidden = !b; updateAnalyze();
  updateGenerate(); $('preview').disabled = b;
}

$('cancel').onclick = () => { S.cancelled = true; engine.cancel(); };

const cutMode = () => document.querySelector('input[name="cutMode"]:checked').value;
function updateCutUI() {
  const m = cutMode();
  $('tempoBox').hidden = m !== 'tempo';
  $('limitsBox').hidden = !(m === 'falas' || m === 'pausas');
}
document.querySelectorAll('input[name="cutMode"]').forEach((r) => r.addEventListener('change', () => { modeTouched = true; updateCutUI(); }));
updateCutUI();

function tempoLimits() {
  let n = Number($('tempoSec').value) || 60;
  n = Math.max(20, Math.min(600, n));
  $('tempoSec').value = n;
  return { min: Math.max(10, n - 5), max: n + 5, target: n };
}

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
    const mode = cutMode();
    const doCut = mode !== 'nenhum';
    if (!doCut && !S.good) throw new Error('Nada para fazer: escolha um jeito de cortar ou um áudio bom para sincronizar.');
    const { min, max, target } = mode === 'tempo' ? tempoLimits() : readTakeLimits();
    say('Lendo o vídeo…', 0.02);
    const vinfo = await probeMedia(engine, S.video.file);
    if (!vinfo.hasVideo) throw new Error('Esse arquivo não tem imagem. Escolha um vídeo.');
    S.video.info = vinfo;
    timeline.setDuration(vinfo.duration);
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
    if (vpcm) timeline.setPeaks(pcmPeaks(vpcm));
    if (S.good) {
      if (!vpcm) throw new Error('O vídeo não tem áudio para comparar com o áudio bom.');
      say('Extraindo o áudio bom…', 0.2);
      const gpcm = await extractPcm(engine, S.good.file, { duration: ginfo.duration, onProgress: (f) => setProgress('prog', 0.2 + 0.2 * f) });
      const res = await runSync(gpcm, vpcm, { onProgress: (f, t) => say(t, 0.4 + 0.4 * f) });
      S.sync = res;
    }
    let keyframes = []; let pauses = [];
    if (doCut) {
      say('Procurando os melhores pontos de corte…', 0.8);
      keyframes = await probeKeyframes(engine, S.video.file);
      if (vpcm) pauses = detectPauses(vpcm, 8000);
      let segs = null;
      if (mode === 'falas' && vinfo.hasAudio) {
        try {
          segs = await transcribeSpeech(vinfo, S.sync, say);
        } catch (err) {
          if (S.cancelled) throw err;
          say('Não consegui transcrever a fala. Vou cortar só pelas pausas e quadros-chave.', 0.9);
          segs = null;
        }
      }
      S.transcript = segs;
      S.plan = planTakes(vinfo.duration, { pauses, keyframes, sentenceEnds: segs ? sentenceEnds(segs) : [], hooks: segs ? hookStarts(segs) : [], min, max, target });
      if (segs) S.plan.takes.forEach((t) => Object.assign(t, describeTake(segmentsInRange(segs, t.start, t.end))));
    } else {
      S.plan = { takes: [{ start: 0, end: vinfo.duration, reencode: false }], mode: 'unico' };
    }
    S.keyframes = keyframes;
    say('Análise concluída.', 1);
    renderSync(); renderPlan();
    (S.sync ? $('syncCard') : $('planCard')).scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  } catch (err) {
    if (S.cancelled) { $('progText').textContent = 'Cancelado.'; setProgress('prog', null); }
    else { showAlert(human(err)); setProgress('prog', null); $('progText').textContent = ''; }
  } finally {
    setBusy(false);
  }
};

// ------------------------------------------------------------------ transcrição
/**
 * Transcreve a fala e devolve os segmentos na linha do tempo do vídeo.
 * Usa o áudio bom (melhor qualidade) no trecho que cobre o vídeo; sem ele, o áudio do próprio vídeo.
 */
async function transcribeSpeech(vinfo, sync, say) {
  const useGood = !!(S.good && sync);
  const src = useGood ? S.good.file : S.video.file;
  const srcDur = useGood ? S.good.info.duration : vinfo.duration;
  let ws = 0; let len = null;
  if (useGood) {
    ws = Math.max(0, sync.offsetSec);
    const we = Math.min(srcDur, sync.offsetSec + sync.rate * vinfo.duration + 1);
    len = Math.max(1, we - ws);
  }
  say('Extraindo o áudio para a transcrição…', 0.82);
  const pcm = await extractPcm(engine, src, { duration: srcDur, start: ws, len, sr: SAMPLE_RATE, onProgress: (f) => say('Extraindo o áudio para a transcrição…', 0.82 + 0.02 * f) });
  const tr = createTranscriber({
    onProgress: (f, file) => say(`Baixando o reconhecimento de fala (só na primeira vez, cerca de 250 MB): ${Math.round(f * 100)}%`, 0.84),
  });
  try {
    say('Carregando o reconhecimento de fala…', 0.84);
    await tr.load();
    const segs = await transcribeAudio(pcm, {
      asrPiece: (a) => tr.run(a),
      shouldStop: () => S.cancelled,
      onProgress: (f) => say(`Transcrevendo a fala… ${Math.round(f * 100)}% (pode levar alguns minutos em vídeos longos)`, 0.86 + 0.1 * f),
    });
    return toVideoTimeline(segs, { offsetSec: useGood ? sync.offsetSec : 0, rate: useGood ? sync.rate : 1, windowStart: ws, duration: vinfo.duration });
  } finally {
    tr.close();
  }
}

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
  if (r.confidence !== 'alta') notes.unshift('Não tenho certeza. Ouça a prévia e marque a confirmação para poder gerar.');
  notes.forEach((n) => { const li = document.createElement('li'); li.textContent = n; ul.append(li); });
  $('confirmRow').hidden = r.confidence === 'alta';
  // Do tempo do áudio bom para o tempo do vídeo.
  timeline.setGood({ start: -r.offsetSec / r.rate, end: (S.good.info.duration - r.offsetSec) / r.rate, name: S.good.file.name });
  updateGenerate();
}

function updateGenerate() {
  const needs = !!S.sync && S.sync.confidence !== 'alta'; // na dúvida, a pessoa confere a prévia antes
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
      onProgress: (f) => setProgress('prog', f), canCopyVideo: canCopyFor(S.video.info),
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
  const modeText = { 'quadros-chave': 'Cortes em quadros-chave: rápidos e sem perda de qualidade.', misto: 'Alguns cortes caem fora dos quadros-chave e serão recodificados (mais lento, mas exatos).', exato: 'Este vídeo quase não tem quadros-chave; os cortes serão exatos, mas precisam recodificar a imagem (mais lento).', unico: 'O vídeo cabe em um único take.', nenhum: '' }[p.mode];
  const lossy = !canCopyFor(S.video.info);
  const note = lossy && p.takes.length > 1 ? ' Este formato de vídeo será recodificado nos cortes para manter a sincronia exata (mais lento).' : '';
  const speech = S.transcript && p.takes.length > 1 ? ' Os cortes foram escolhidos no fim das frases, e cada take recebeu um título e um trecho da fala.' : '';
  $('planInfo').textContent = `${p.takes.length} ${p.takes.length === 1 ? 'take' : 'takes'}. ${note ? '' : modeText}${note.trim()}${speech}`;
  const ol = $('takesList'); ol.replaceChildren();
  timeline.setTakes(p.takes);
  p.takes.forEach((t, i) => {
    const li = document.createElement('li'); li.dataset.i = i;
    const head = document.createElement('div'); head.className = 't-head';
    const n = document.createElement('div'); n.className = 't-name';
    n.textContent = `Take ${String(i + 1).padStart(2, '0')}${t.title ? ' · ' + t.title : ''}`;
    head.append(n);
    if (S.transcript) {
      const tag = document.createElement('span');
      tag.className = 't-tag ' + (t.speech ? 'fala' : 'semfala');
      tag.textContent = t.speech ? 'com fala' : 'sem fala · música ou ruído';
      head.append(tag);
    }
    const m = document.createElement('div'); m.className = 't-meta';
    m.textContent = `${fmtClock(t.start, 1)} – ${fmtClock(t.end, 1)} · ${fmtClock(t.end - t.start, 1)}`;
    const ex = document.createElement('div'); ex.className = 't-excerpt';
    ex.textContent = t.excerpt || (S.transcript ? 'Nenhuma fala neste trecho.' : '');
    const see = document.createElement('button'); see.type = 'button'; see.className = 'play';
    see.setAttribute('aria-label', `Ver take ${i + 1}`); see.onclick = () => showTake(i);
    const left = document.createElement('div'); left.append(head, m, ex);
    const right = document.createElement('div'); right.className = 't-right';
    const st = document.createElement('div'); st.className = 't-state'; st.textContent = 'Aguardando';
    const bar = document.createElement('div'); bar.className = 't-bar'; bar.append(document.createElement('span'));
    li.append(see, left, right, st, bar); ol.append(li);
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
      li.classList.remove('err'); st.textContent = 'Gerando…'; bar.style.width = '0%'; timeline.setTakeState(i, 'doing');
      const inCover = !S.sync || (t.end > S.sync.coverStart && t.start < S.sync.coverEnd);
      try {
        const bytes = await exportTake(engine, S.video.file, S.good && inCover ? S.good.file : null, t, sync, {
          onProgress: (f) => { bar.style.width = Math.round(f * 100) + '%'; }, canCopyVideo: canCopyFor(S.video.info),
        });
        const slug = slugify(t.title || '');
        const name = `${base} - ${S.plan.takes.length > 1 ? 'take ' + String(i + 1).padStart(pad, '0') : 'sincronizado'}${slug ? ' - ' + slug : ''}.mp4`;
        S.results.push({ name, bytes });
        bar.style.width = '100%'; timeline.setTakeState(i, 'done');
        st.textContent = `Pronto · ${sizeText(bytes.length)}${S.sync && !inCover ? ' · fora do áudio bom (som da câmera)' : ''}`;
        const a = document.createElement('a'); a.className = 'dl'; a.textContent = 'Baixar'; a.href = blobUrl(bytes, 'video/mp4'); a.download = name;
        const right = li.querySelector('.t-right'); right.replaceChildren(a);
      } catch (err) {
        if (S.cancelled) { st.textContent = 'Cancelado'; bar.style.width = '0%'; timeline.setTakeState(i, ''); break; }
        failed++; timeline.setTakeState(i, 'err'); li.classList.add('err'); st.textContent = human(err).split('\n')[0];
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
const MAX_CONVERT = 1.5e9;
const TOO_BIG = 'Este arquivo é grande demais para converter no navegador (limite prático ~1,5 GB). Use um computador com mais memória ou corte o vídeo antes.';
const conv = { busy: false, file: null, info: null, format: 'mp4', quality: 'original', height: 0, speed: 'equilibrada' };
function chips(id, items, key, onPick) {
  const box = $(id);
  items.forEach(([val, label]) => {
    const b = document.createElement('button'); b.type = 'button'; b.setAttribute('role', 'radio'); b.textContent = label;
    b.onclick = () => { conv[key] = val; [...box.children].forEach((c) => c.setAttribute('aria-checked', String(c === b))); onPick?.(); };
    b.setAttribute('aria-checked', String(conv[key] === val)); box.append(b);
  });
}
chips('convFormats', Object.entries(CONVERT_FORMATS).map(([k, v]) => [k, v.label]), 'format');
chips('convQuality', [['original', 'Original'], ['alta', 'Alta'], ['media', 'Equilibrada'], ['baixa', 'Menor arquivo']], 'quality');
chips('convSpeed', [['equilibrada', 'Equilibrada (menor arquivo)'], ['rapida', 'Rápida (arquivo maior)']], 'speed');
chips('convHeight', [[0, 'Original'], [1080, '1080p'], [720, '720p'], [480, '480p']], 'height');

function setConv(f) {
  conv.file = f; monConv.load(f); $('convName').textContent = f.name; $('convMeta').textContent = sizeText(f.size);
  $('dropConv').classList.add('has'); $('convResult').replaceChildren(); $('convert').disabled = conv.busy; showAlert('');
}
bindDrop('dropConv', 'convInput', (f) => { driveConv.cancel(); setConv(f); });
const driveConv = bindDriveForm($('driveConv'), {
  onError: showAlert,
  onChange: () => { $('convert').disabled = conv.busy || driveConv.busy || !conv.file; },
  canStart: () => { if (conv.busy) showAlert('Espere a conversão terminar ou cancele antes de trocar o arquivo.'); return !conv.busy; },
  maxBytes: MAX_CONVERT, tooBig: TOO_BIG,
  onFile: (f) => { setConv(f); $('convert').click(); }, // quem cola um link quer o vídeo convertido
});

$('convCancel').onclick = () => { S.cancelled = true; engine.cancel(); };
$('convert').onclick = async () => {
  showAlert(''); S.cancelled = false; conv.busy = true; $('convert').disabled = true; $('convCancel').hidden = false; $('convResult').replaceChildren();
  $('convText').textContent = 'Lendo o vídeo…'; setProgress('convProg', 0);
  try {
    if (conv.file.size > MAX_CONVERT) throw new Error(TOO_BIG);
    const info = await probeMedia(engine, conv.file);
    if (!info.hasVideo) throw new Error('Esse arquivo não tem imagem. Para áudio, use a aba Áudio.');
    $('convText').textContent = canRemux(info, conv) ? 'Trocando o formato, sem recodificar…' : 'Convertendo… (vídeos longos levam um tempo; mantenha esta aba aberta)';
    const bytes = await convertVideo(engine, conv.file, { info, format: conv.format, quality: conv.quality, height: conv.height, speed: conv.speed }, {
      duration: info.duration, onProgress: (f) => setProgress('convProg', f),
    });
    const ext = CONVERT_FORMATS[conv.format].ext;
    const name = `${safeName(conv.file.name)}.${ext}`;
    const a = document.createElement('a'); a.className = 'secondary';
    const label = document.createElement('span'); label.textContent = `Baixar ${name} (${sizeText(bytes.length)})`; a.append(label);
    a.href = blobUrl(bytes, ext === 'webm' ? 'video/webm' : 'video/mp4'); a.download = name;
    $('convResult').replaceChildren(a); $('convText').textContent = 'Pronto.';
  } catch (err) {
    if (S.cancelled) $('convText').textContent = 'Cancelado.'; else { showAlert(human(err)); $('convText').textContent = ''; }
  } finally { setProgress('convProg', null); $('convCancel').hidden = true; conv.busy = false; $('convert').disabled = !conv.file || driveConv.busy; }
};

// cabeçalho de segurança: o motor só é baixado quando precisar (primeira análise/conversão).
if (!window.isSecureContext && location.hostname !== 'localhost') setNote('Aviso: abra esta página por https para o processamento funcionar.');
