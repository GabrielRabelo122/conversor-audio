// Operações de vídeo montadas sobre o Engine (FFmpeg no navegador).
import { parseProgressTime } from './engine.js';
import { logoSpot, captionSteps, drawCaption, fontFamily } from './captions.js';
import { Unsupported } from './native.js';

const SR = 8000;
let seq = 0;
/** Nome próprio para cada arquivo temporário: há tarefas ao mesmo tempo no mesmo motor. */
const temp = (ext) => `/t${++seq}.${ext}`;
const COPY_CODECS = new Set(['h264', 'hevc', 'av1', 'vp9', 'mpeg4']);

/**
 * Pode copiar o vídeo sem recodificar? Só em MP4/MOV: nesses o corte no keyframe é exato.
 * Em MKV/WebM o -ss com -c copy pode começar até 2 s antes (o índice de busca é esparso),
 * e o áudio ficaria dessincronizado. Nesses casos recodificamos o vídeo.
 */
export function canCopyFor(info) {
  return COPY_CODECS.has(info?.vcodec) && /mov|mp4/.test(info?.container || '');
}

export function fmtClock(sec, decimals = 0) {
  if (!isFinite(sec)) return '–';
  const sign = sec < 0 ? '-' : '';
  sec = Math.abs(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec - h * 3600 - m * 60;
  const ss = s.toFixed(decimals).padStart(decimals ? 3 + decimals : 2, '0');
  return `${sign}${h ? h + ':' + String(m).padStart(2, '0') : m}:${ss}`;
}

/** Lê duração e streams. Lança Error em português se o arquivo não for mídia. */
export async function probeMedia(engine, file) {
  const m = await engine.mount(file);
  try {
    const { text } = await engine.probe(['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', m.path]);
    let j;
    try { j = JSON.parse(text); } catch { j = null; }
    const streams = j?.streams || [];
    if (!streams.length) throw new Error(`Não consegui ler "${file.name}". O arquivo parece não ser um vídeo/áudio válido.`);
    const v = streams.find((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
    const a = streams.find((s) => s.codec_type === 'audio');
    const duration = Number(j.format?.duration) || Number(v?.duration) || Number(a?.duration) || 0;
    if (!(duration > 0)) throw new Error(`Não consegui descobrir a duração de "${file.name}".`);
    let fps = 0;
    if (v?.avg_frame_rate && /^\d+\/\d+$/.test(v.avg_frame_rate)) {
      const [n, d] = v.avg_frame_rate.split('/').map(Number);
      fps = d ? n / d : 0;
    }
    return {
      duration,
      hasVideo: !!v, hasAudio: !!a,
      vcodec: v?.codec_name || null, acodec: a?.codec_name || null,
      width: v?.width || 0, height: v?.height || 0, fps,
      container: j.format?.format_name || '',
    };
  } finally {
    await engine.unmount(m.dir);
  }
}

/**
 * Áudio mono (Int16Array) de um arquivo. Padrão: 8 kHz, para a análise de sincronia.
 * sr e um trecho (start, len em s) permitem extrair só o que a transcrição precisa.
 */
export async function extractPcm(engine, file, { duration, onProgress, sr = SR, start = 0, len = null, channels = 1 } = {}) {
  const m = await engine.mount(file);
  const out = temp('pcm');
  const span = len ?? duration;
  const seek = start > 0 ? ['-ss', String(start)] : [];
  const cut = len != null ? ['-t', String(len)] : [];
  try {
    const r = await engine.exec(['-v', 'error', '-stats', ...seek, '-i', m.path, ...cut, '-map', '0:a:0', '-vn', '-ac', String(channels), '-ar', String(Math.round(sr)), '-f', 's16le', '-y', out], {
      onLine: (line) => {
        const t = parseProgressTime(line);
        if (t != null && span && onProgress) onProgress(Math.min(1, t / span));
      },
    });
    if (r.code !== 0) throw new Error(`Não consegui extrair o áudio de "${file.name}". Ele tem trilha de áudio?`);
    const bytes = await engine.readFile(out);
    // copia para um buffer alinhado (o do wasm pode não estar alinhado a 2 bytes)
    const copy = new Uint8Array(bytes.length - (bytes.length % 2));
    copy.set(bytes.subarray(0, copy.length));
    return new Int16Array(copy.buffer);
  } finally {
    await engine.deleteFile(out);
    await engine.unmount(m.dir);
  }
}

/** Roda a análise de sincronia num Worker. */
export function runSync(srcPcm, refPcm, { onProgress } = {}) {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL('./sync-worker.js', import.meta.url), { type: 'module' });
    w.onmessage = (ev) => {
      const d = ev.data;
      if (d.type === 'progress') onProgress?.(d.f, d.text);
      else if (d.type === 'done') { w.terminate(); resolve(d.result); }
      else if (d.type === 'error') { w.terminate(); reject(new Error(d.message)); }
    };
    w.onerror = (e) => { w.terminate(); reject(new Error(e.message || 'Falha na análise de sincronia.')); };
    w.postMessage({ src: srcPcm, ref: refPcm });
  });
}

const RAW = ['-f', 's16le', '-ar', '48000', '-ac', '2'];
const f3 = (x) => (Math.round(x * 1000) / 1000).toString();

/**
 * Monta os argumentos do ffmpeg para exportar [start, end) do vídeo.
 * sync = { offsetSec, rate } liga o tempo t do vídeo ao áudio bom: t_bom = offsetSec + rate * t.
 * Entradas: 0 = vídeo, 1 = áudio bom (se houver).
 */
export function buildTakeArgs({ video, good, raw = false, start, end, reencode, sync, out, canCopyVideo = true }) {
  const dur = end - start;
  const args = ['-v', 'error', '-stats'];
  // +0,5 ms: garante cair no quadro-chave que escolhemos, não no anterior
  args.push('-ss', f3(start + (reencode ? 0 : 0.0005)), '-i', video);
  const copyV = !reencode && canCopyVideo;
  if (good && sync) {
    const rate = sync.rate || 1;
    const goodStart = sync.offsetSec + rate * start;
    const pad = goodStart < 0 ? -goodStart / rate : 0; // silêncio no começo se o áudio bom ainda não existia
    args.push('-ss', f3(Math.max(0, goodStart)), '-t', f3(rate * (dur - pad) + 0.5), ...(raw ? RAW : []), '-i', good);
    const filters = [];
    if (Math.abs(rate - 1) > 1e-7) filters.push(`atempo=${rate.toFixed(8)}`);
    if (pad > 0.0005) filters.push(`adelay=${Math.round(pad * 1000)}:all=1`);
    filters.push('apad');
    args.push('-map', '0:v:0', '-map', '1:a:0', '-af', filters.join(','));
    args.push('-c:v', ...(copyV ? ['copy'] : ['libx264', '-preset', 'ultrafast', '-crf', '22', '-pix_fmt', 'yuv420p']));
    args.push('-c:a', 'aac', '-b:a', '192k');
  } else {
    args.push('-map', '0:v:0', '-map', '0:a:0?');
    if (copyV) args.push('-c', 'copy');
    else args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '22', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k');
  }
  args.push('-t', f3(dur), '-avoid_negative_ts', 'make_zero', '-movflags', '+faststart', '-y', out);
  return args;
}

/**
 * Vídeo inteiro com o som da mesa, sem recodificar a imagem quando dá. Devolve um File ou Blob.
 * O caminho rápido grava em disco; o compatível guarda tudo na memória e tem limite de tamanho.
 */
export async function exportWhole(native, engine, videoFile, soundFile, info, sync, { onProgress, maxMemory = 1.5e9 } = {}) {
  const duration = info.duration;
  if (!slow.has(videoFile) && !slow.has(soundFile)) {
    try { return await native.whole({ file: videoFile, sound: soundFile, sync, duration }, { onProgress }); } catch (err) {
      if (!(err instanceof Unsupported)) throw err;
      console.info('Vídeo inteiro pelo caminho compatível:', err.message);
    }
  }
  if (videoFile.size > maxMemory) throw new Error('Este vídeo é grande demais para sair inteiro neste navegador (limite de 1,5 GB aqui). Use o Chrome ou o Edge no computador, ou faça cortes.');
  // O som vem em pedaços: um Blob grande vai para o disco, não para a memória.
  const pieces = [];
  const rate = sync.rate || 1;
  for (let at = 0; at < duration; at += 300) {
    const len = Math.min(300, duration - at);
    pieces.push(new Blob([await listen(native, engine, soundFile, { start: sync.offsetSec + rate * at, len: len * rate, sr: 48000 / rate, channels: 2 })]));
    onProgress?.(0.3 * Math.min(1, (at + len) / duration));
  }
  const mv = await engine.mount(videoFile);
  const mg = await engine.mount(new File(pieces, 'mesa.pcm'));
  const out = '/inteiro.mp4';
  try {
    const args = buildTakeArgs({ video: mv.path, good: mg.path, raw: true, start: 0, end: duration, reencode: false, sync: { offsetSec: 0, rate: 1 }, out, canCopyVideo: canCopyFor(info) });
    const r = await engine.exec(args, { onLine: (line) => { const t = parseProgressTime(line); if (t != null) onProgress?.(0.3 + 0.7 * Math.min(1, t / duration)); } });
    if (r.code !== 0) throw new Error('Não consegui montar o vídeo inteiro.\n' + r.log.split('\n').slice(-6).join('\n'));
    return new Blob([await engine.readFile(out)], { type: 'video/mp4' });
  } finally {
    await engine.deleteFile(out);
    await engine.unmount(mg.dir);
    await engine.unmount(mv.dir);
  }
}

/** Tamanho e taxa do corte pronto. */
export function cutSize(vertical, info = {}) {
  if (vertical) return { width: 1080, height: 1920, bitrate: 8e6 };
  const small = Math.min(info.width || 0, info.height || 0) < 1000; // não estica vídeo de 720p no YouTube
  return small ? { width: 1280, height: 720, bitrate: 5e6 } : { width: 1920, height: 1080, bitrate: 9e6 };
}

/** Junta a imagem pronta com o som, sem recodificar a imagem. */
export const buildMuxArgs = ({ video, sound, dur, out }) => ['-v', 'error', '-i', video, ...(sound ? [...RAW, '-i', sound] : []), '-map', '0:v:0', ...(sound ? ['-map', '1:a:0', '-c:a', 'aac', '-b:a', '192k'] : []),
  '-c:v', 'copy', '-t', f3(dur), '-movflags', '+faststart', '-y', out];

/**
 * Caminho compatível (sem os codecs do computador): enquadra, põe o logo e a legenda com o FFmpeg.
 * vertical: 1080x1920 (Instagram); senão 16:9 (YouTube). frame: 0 (esquerda) a 1 (direita). sound: PCM; captions: lista do concat.
 */
export function buildCutArgs({ video, sound, start, end, vertical, frame = 0.5, info = {}, logo, spot = logoSpot(vertical), captions, out }) {
  const dur = end - start;
  const { width: w, height: h } = cutSize(vertical, info);
  const args = ['-v', 'error', '-stats', '-ss', f3(start), '-t', f3(dur + 0.2), '-i', video];
  let n = 0;
  const input = (...a) => { args.push(...a); return ++n; };
  const s = sound && input(...RAW, '-i', sound);
  const l = logo && input('-i', logo);
  const c = captions && input('-f', 'concat', '-safe', '0', '-i', captions);
  const v = vertical
    ? [`crop=w='min(iw,ih*9/16)':h='min(ih,iw*16/9)':x='(iw-ow)*${f3(Math.max(0, Math.min(1, frame)))}':y='(ih-oh)/2'`, `scale=${w}:${h}`]
    : [`scale=${w}:${h}:force_original_aspect_ratio=decrease`, `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2`];
  v.push('setsar=1');
  if (info.fps > 31) v.push('fps=30');
  const filters = [];
  let chain = `[0:v:0]${v.join(',')}`;
  if (l) {
    filters.push(`[${l}:v]scale=${Math.round(w * spot.width)}:-1[logo]`);
    chain += `[quadro];[quadro][logo]overlay=${Math.round(w * spot.left)}:${Math.round(h * spot.top)}`;
  }
  if (c) chain += `[base];[base][${c}:v]overlay=0:0`;
  filters.push(`${chain},format=yuv420p[v]`);
  args.push('-filter_complex', filters.join(';'), '-map', '[v]', ...(s ? ['-map', `${s}:a:0`, '-c:a', 'aac', '-b:a', '192k'] : []), '-t', f3(dur),
    '-c:v', 'libx264', '-preset', 'superfast', '-crf', '21', '-x264-params', 'lookahead-threads=1:sliced-threads=0', '-movflags', '+faststart', '-y', out);
  return args;
}

/** Desenha cada momento da legenda numa imagem transparente e devolve a lista para o concat do FFmpeg. */
async function captionImages(engine, captions, { width, height, vertical, look, font, dur }) {
  if (!('done' in font)) { font.done = new FontFace(fontFamily(look.font), font.bytes).load().then((f) => document.fonts.add(f)); }
  await font.done;
  const files = [];
  const put = async (draw) => {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    const k = width / (vertical ? 1080 : 1920);
    ctx.scale(k, k);
    draw?.(ctx);
    const name = temp('png');
    await engine.writeFile(name, new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer()));
    files.push(name);
    return name;
  };
  const blank = await put();
  const list = ['ffconcat version 1.0'];
  let at = 0;
  const show = (name, until) => { if (until - at > 0.0005) { list.push(`file ${name}`, `duration ${(until - at).toFixed(3)}`); at = until; } };
  for (const s of captionSteps(captions, look)) {
    show(blank, s.start);
    show(await put((ctx) => drawCaption(ctx, s.cap, s.start, { vertical, look, still: true })), s.end);
  }
  show(blank, dur + 1);
  list.push(`file ${blank}`);
  const text = temp('txt');
  await engine.writeFile(text, new TextEncoder().encode(list.join('\n')));
  return { list: text, files: [...files, text] };
}

const rawBytes = (pcm) => new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength).slice();

/**
 * Som de um trecho. Usa os codecs do computador e cai para o FFmpeg. O mesmo arquivo usa sempre o mesmo leitor:
 * cada um conta o começo de um MP3 de um jeito, e misturar os dois tiraria o som do lugar.
 */
const slow = new WeakSet();
export async function listen(native, engine, file, { start = 0, len, sr = SR, channels = 1, onProgress } = {}) {
  if (!slow.has(file)) {
    try { return await native.pcm(file, { start, len, sr, channels, onProgress }); } catch (err) {
      if (!(err instanceof Unsupported)) throw err;
      slow.add(file);
    }
  }
  const lead = Math.max(0, -start);
  const pcm = await extractPcm(engine, file, { duration: len, start: Math.max(0, start), len: len - lead, sr, channels, onProgress });
  const out = new Int16Array(Math.round(len * sr) * channels);
  const at = Math.round(lead * sr) * channels;
  out.set(pcm.subarray(0, Math.max(0, out.length - at)), at);
  return out;
}
export const isSlow = (file) => slow.has(file);

/**
 * Gera um corte e devolve os bytes do MP4 de cada versão. versions: [{ captions | null }]; sound: PCM estéreo 48 kHz ou null.
 * logo: bytes do PNG; font: { bytes }.
 */
export async function exportCut(native, engine, videoFile, cut, { onProgress, versions, sound, logo, spot = logoSpot(vertical), font, look, vertical, frame, info }) {
  const dur = cut.end - cut.start;
  const size = cutSize(vertical, info);
  const made = [];
  const out = temp('mp4');
  const wav = sound && temp('pcm');
  if (sound) await engine.writeFile(wav, rawBytes(sound));
  try {
    try {
      if (slow.has(videoFile)) throw new Unsupported();
      const pics = await native.cut({ file: videoFile, start: cut.start, end: cut.end, vertical, frame, ...size, logo, spot, font: font?.bytes, fontKey: look?.font, look, versions }, { onProgress: (f) => onProgress?.(f * 0.97) });
      for (const p of pics) {
        const pic = temp('mp4');
        await engine.writeFile(pic, new Uint8Array(p));
        const r = await engine.exec(buildMuxArgs({ video: pic, sound: wav, dur, out }));
        await engine.deleteFile(pic);
        if (r.code !== 0) throw new Error('Não consegui juntar o som deste corte.');
        made.push(await engine.readFile(out));
      }
      return made;
    } catch (err) {
      if (!(err instanceof Unsupported)) throw err;
      if (err.message) console.info('Corte pelo caminho compatível:', err.message);
    }
    const mv = await engine.mount(videoFile);
    let pics = null;
    try {
      if (logo) await engine.writeFile('/logo.png', logo.slice());
      for (const [i, v] of versions.entries()) {
        pics = v.captions ? await captionImages(engine, v.captions, { ...size, vertical, look, font, dur }) : null;
        const r = await engine.exec(buildCutArgs({ video: mv.path, sound: wav, start: cut.start, end: cut.end, vertical, frame, info, logo: logo && '/logo.png', spot, captions: pics?.list, out }), {
          onLine: (line) => { const t = parseProgressTime(line); if (t != null) onProgress?.(Math.min(1, (i + t / dur) / versions.length)); },
        });
        if (r.code !== 0) throw new Error('Não consegui gerar este corte.\n' + r.log.split('\n').slice(-6).join('\n'));
        made.push(await engine.readFile(out));
        for (const f of pics?.files || []) await engine.deleteFile(f);
      }
      return made;
    } finally { await engine.unmount(mv.dir); }
  } finally {
    if (wav) await engine.deleteFile(wav);
    await engine.deleteFile(out);
  }
}

// Áudio do WebM em Vorbis: o codificador Opus deste motor derruba a aba do navegador.
export const CONVERT_FORMATS = {
  mp4: { label: 'MP4 (H.264)', ext: 'mp4', v: ['libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p'], a: ['aac', '-b:a', '160k'], extra: ['-movflags', '+faststart'], crf: true },
  webm: { label: 'WebM (VP8)', ext: 'webm', v: ['libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '0'], a: ['libvorbis', '-b:a', '160k'], extra: [], crf: true },
  mov: { label: 'MOV (H.264)', ext: 'mov', v: ['libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p'], a: ['aac', '-b:a', '160k'], extra: [], crf: true },
  mkv: { label: 'MKV (H.264)', ext: 'mkv', v: ['libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p'], a: ['aac', '-b:a', '160k'], extra: [], crf: true },
};

/** Dá para só trocar o contêiner, sem recodificar? Instantâneo e sem perda. */
export function canRemux(info, { format, quality, height = 0 }) {
  return quality === 'original' && format !== 'webm' && info?.vcodec === 'h264'
    && (!height || (info.height > 0 && Math.min(info.height, info.width || Infinity) <= height));
}

export function buildRemuxArgs({ input, out, info, format }) {
  const audio = ['aac', 'mp3'].includes(info?.acodec) ? ['copy'] : CONVERT_FORMATS[format].a;
  return ['-v', 'error', '-stats', '-i', input, '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'copy', '-c:a', ...audio,
    ...CONVERT_FORMATS[format].extra, '-y', out];
}

// 'rapida' usa a predefinição mais veloz do x264: cerca de 2,5x mais rápido, mas o arquivo fica bem maior.
export function buildConvertArgs({ input, out, format, quality = 'media', height = 0, speed = 'equilibrada', videoBitrate = 0, audioBitrate = 0 }) {
  const f = CONVERT_FORMATS[format];
  const crf = { original: 18, alta: 20, media: 24, baixa: 29 }[quality] ?? 24;
  const preset = speed === 'equilibrada' ? 'veryfast' : 'ultrafast';
  const args = ['-v', 'error', '-stats', '-i', input, '-map', '0:v:0?', '-map', '0:a:0?'];
  const vf = [];
  if (height) vf.push(`scale='if(gt(iw,ih),-2,trunc(min(${height},iw)/2)*2)':'if(gt(iw,ih),trunc(min(${height},ih)/2)*2,-2)'`);
  if (vf.length) args.push('-vf', vf.join(','));
  args.push('-c:v', ...f.v.map((x) => (x === 'veryfast' ? preset : x)).filter((x, i, all) => !(videoBitrate && (x === '-b:v' || all[i - 1] === '-b:v'))));
  if (videoBitrate) args.push('-b:v', String(videoBitrate), '-maxrate', String(Math.round(videoBitrate * 1.5)), '-bufsize', String(videoBitrate * 3));
  else args.push('-crf', String(f.crf && format === 'webm' ? crf + 6 : crf));
  // Motor com várias threads: o lookahead paralelo do x264 derruba o WebAssembly neste preset.
  // Com uma thread só no lookahead, o resultado é igual e a conversão continua rápida.
  if (f.v[0] === 'libx264' && preset === 'veryfast') args.push('-x264-params', 'lookahead-threads=1:sliced-threads=0');
  args.push('-c:a', ...f.a.map((x) => (audioBitrate && x === '160k' ? String(audioBitrate) : x)), ...f.extra, '-y', out);
  return args;
}

export async function convertVideo(engine, file, opts, { onProgress, duration } = {}) {
  const m = await engine.mount(file);
  const out = `/conv.${CONVERT_FORMATS[opts.format].ext}`;
  const remux = canRemux(opts.info, opts);
  try {
    const r = await engine.exec(remux ? buildRemuxArgs({ input: m.path, out, ...opts }) : buildConvertArgs({ input: m.path, out, ...opts }), {
      onLine: (line) => { const t = parseProgressTime(line); if (t != null && duration && onProgress) onProgress(Math.min(1, t / duration)); },
    });
    if (r.code !== 0) throw new Error('O ffmpeg não conseguiu converter este vídeo.\n' + r.log.split('\n').slice(-6).join('\n'));
    return await engine.readFile(out);
  } finally {
    await engine.deleteFile(out);
    await engine.unmount(m.dir);
  }
}
