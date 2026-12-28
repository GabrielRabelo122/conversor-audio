// Operações de vídeo montadas sobre o Engine (FFmpeg no navegador).
import { parseProgressTime } from './engine.js';
import { logoSpot } from './captions.js';

const SR = 8000;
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
export async function extractPcm(engine, file, { duration, onProgress, sr = SR, start = 0, len = null } = {}) {
  const m = await engine.mount(file);
  const out = '/a.pcm';
  const span = len ?? duration;
  const seek = start > 0 ? ['-ss', String(start)] : [];
  const cut = len != null ? ['-t', String(len)] : [];
  try {
    const r = await engine.exec(['-v', 'error', '-stats', ...seek, '-i', m.path, ...cut, '-map', '0:a:0', '-vn', '-ac', '1', '-ar', String(sr), '-f', 's16le', '-y', out], {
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

/** Tempos (s) dos quadros-chave do vídeo, em ordem. */
export async function probeKeyframes(engine, file) {
  const m = await engine.mount(file);
  try {
    const { text } = await engine.probe(['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,flags', '-of', 'csv=p=0', m.path]);
    const out = [];
    for (const line of text.split('\n')) {
      const [t, flags] = line.trim().split(',');
      if (flags && flags.includes('K') && t && isFinite(Number(t))) out.push(Number(t));
    }
    return out.sort((a, b) => a - b);
  } finally {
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

const f3 = (x) => (Math.round(x * 1000) / 1000).toString();

/**
 * Monta os argumentos do ffmpeg para exportar [start, end) do vídeo.
 * sync = { offsetSec, rate } liga o tempo t do vídeo ao áudio bom: t_bom = offsetSec + rate * t.
 * Entradas: 0 = vídeo, 1 = áudio bom (se houver).
 */
export function buildTakeArgs({ video, good, start, end, reencode, sync, out, canCopyVideo = true }) {
  const dur = end - start;
  const args = ['-v', 'error', '-stats'];
  // +0,5 ms: garante cair no quadro-chave que escolhemos, não no anterior
  args.push('-ss', f3(start + (reencode ? 0 : 0.0005)), '-i', video);
  const copyV = !reencode && canCopyVideo;
  if (good && sync) {
    const rate = sync.rate || 1;
    const goodStart = sync.offsetSec + rate * start;
    const pad = goodStart < 0 ? -goodStart / rate : 0; // silêncio no começo se o áudio bom ainda não existia
    args.push('-ss', f3(Math.max(0, goodStart)), '-t', f3(rate * (dur - pad) + 0.5), '-i', good);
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

/** Roda um take e devolve os bytes do MP4. */
export async function exportTake(engine, videoFile, goodFile, take, sync, { onProgress, canCopyVideo = true } = {}) {
  const mv = await engine.mount(videoFile);
  const mg = goodFile ? await engine.mount(goodFile) : null;
  const out = '/take.mp4';
  try {
    const args = buildTakeArgs({ video: mv.path, good: mg?.path, start: take.start, end: take.end, reencode: take.reencode, sync: mg ? sync : null, out, canCopyVideo });
    const dur = take.end - take.start;
    const r = await engine.exec(args, {
      onLine: (line) => { const t = parseProgressTime(line); if (t != null && onProgress) onProgress(Math.min(1, t / dur)); },
    });
    if (r.code !== 0) throw new Error('O ffmpeg não conseguiu gerar este trecho.\n' + r.log.split('\n').slice(-6).join('\n'));
    return await engine.readFile(out);
  } finally {
    await engine.deleteFile(out);
    if (mg) await engine.unmount(mg.dir);
    await engine.unmount(mv.dir);
  }
}

/**
 * Argumentos de um corte pronto para postar: enquadra, põe o logo e a legenda, troca o som se houver áudio da mesa.
 * vertical: 1080x1920 (Instagram); senão 16:9 (YouTube). frame: 0 (esquerda) a 1 (direita).
 */
export function buildCutArgs({ video, good, sync, start, end, vertical, frame = 0.5, info = {}, logo, ass, out }) {
  const dur = end - start;
  const small = !vertical && Math.min(info.width || 0, info.height || 0) < 1000; // não estica vídeo de 720p no YouTube
  const [w, h] = vertical ? [1080, 1920] : small ? [1280, 720] : [1920, 1080];
  const args = ['-v', 'error', '-stats', '-ss', f3(start), '-t', f3(dur + 0.2), '-i', video];
  let audio = '0:a:0?';
  const filters = [];
  if (good && sync) {
    const rate = sync.rate || 1;
    const at = sync.offsetSec + rate * start;
    const pad = at < 0 ? -at / rate : 0;
    args.push('-ss', f3(Math.max(0, at)), '-t', f3(rate * (dur - pad) + 0.5), '-i', good);
    const af = [];
    if (Math.abs(rate - 1) > 1e-7) af.push(`atempo=${rate.toFixed(8)}`);
    if (pad > 0.0005) af.push(`adelay=${Math.round(pad * 1000)}:all=1`);
    af.push('apad');
    filters.push(`[1:a:0]${af.join(',')}[som]`);
    audio = '[som]';
  }
  if (logo) args.push('-i', logo);
  const v = vertical
    ? [`crop=w='min(iw,ih*9/16)':h='min(ih,iw*16/9)':x='(iw-ow)*${f3(Math.max(0, Math.min(1, frame)))}':y='(ih-oh)/2'`, `scale=${w}:${h}`]
    : [`scale=${w}:${h}:force_original_aspect_ratio=decrease`, `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2`];
  v.push('setsar=1');
  if (info.fps > 31) v.push('fps=30');
  let chain = `[0:v:0]${v.join(',')}`;
  if (logo) {
    const spot = logoSpot(vertical);
    filters.push(`[${good && sync ? 2 : 1}:v]scale=${Math.round(w * spot.width)}:-1[logo]`);
    chain += `[quadro];[quadro][logo]overlay=W-w-${Math.round(w * spot.right)}:${Math.round(h * spot.top)}`;
  }
  if (ass) chain += `,ass=${ass}:fontsdir=/fontes`;
  filters.push(`${chain},format=yuv420p[v]`);
  args.push('-filter_complex', filters.join(';'), '-map', '[v]', '-map', audio, '-t', f3(dur),
    '-c:v', 'libx264', '-preset', 'superfast', '-crf', '21', '-x264-params', 'lookahead-threads=1:sliced-threads=0',
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-movflags', '+faststart', '-y', out);
  return args;
}

/** Gera um corte e devolve os bytes do MP4. assText: legenda pronta; logo: bytes do PNG; font: bytes do TTF. */
export async function exportCut(engine, videoFile, goodFile, cut, { onProgress, assText, logo, font, ...opts } = {}) {
  const mv = await engine.mount(videoFile);
  const mg = goodFile ? await engine.mount(goodFile) : null;
  const out = '/corte.mp4';
  try {
    if (logo) await engine.writeFile('/logo.png', logo.slice());
    if (assText) {
      await engine.makeDir('/fontes');
      await engine.writeFile('/fontes/legenda.ttf', font.slice());
      await engine.writeFile('/legenda.ass', new TextEncoder().encode(assText));
    }
    const r = await engine.exec(buildCutArgs({
      video: mv.path, good: mg?.path, start: cut.start, end: cut.end, logo: logo && '/logo.png', ass: assText && '/legenda.ass', out, ...opts,
    }), {
      onLine: (line) => { const t = parseProgressTime(line); if (t != null) onProgress?.(Math.min(1, t / (cut.end - cut.start))); },
    });
    if (r.code !== 0) throw new Error('Não consegui gerar este corte.\n' + r.log.split('\n').slice(-6).join('\n'));
    return await engine.readFile(out);
  } finally {
    await engine.deleteFile(out);
    if (mg) await engine.unmount(mg.dir);
    await engine.unmount(mv.dir);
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
    && (!height || (info.height > 0 && info.height <= height));
}

export function buildRemuxArgs({ input, out, info, format }) {
  const audio = ['aac', 'mp3'].includes(info?.acodec) ? ['copy'] : CONVERT_FORMATS[format].a;
  return ['-v', 'error', '-stats', '-i', input, '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'copy', '-c:a', ...audio,
    ...CONVERT_FORMATS[format].extra, '-y', out];
}

// 'rapida' usa a predefinição mais veloz do x264: cerca de 2,5x mais rápido, mas o arquivo fica bem maior.
export function buildConvertArgs({ input, out, format, quality = 'media', height = 0, speed = 'equilibrada' }) {
  const f = CONVERT_FORMATS[format];
  const crf = { original: 18, alta: 20, media: 24, baixa: 29 }[quality] ?? 24;
  const preset = speed === 'equilibrada' ? 'veryfast' : 'ultrafast';
  const args = ['-v', 'error', '-stats', '-i', input, '-map', '0:v:0?', '-map', '0:a:0?'];
  const vf = [];
  if (height) vf.push(`scale=-2:'min(${height},ih)'`);
  if (vf.length) args.push('-vf', vf.join(','));
  args.push('-c:v', ...f.v.map((x) => (x === 'veryfast' ? preset : x)), '-crf', String(f.crf && format === 'webm' ? crf + 6 : crf));
  // Motor com várias threads: o lookahead paralelo do x264 derruba o WebAssembly neste preset.
  // Com uma thread só no lookahead, o resultado é igual e a conversão continua rápida.
  if (f.v[0] === 'libx264' && preset === 'veryfast') args.push('-x264-params', 'lookahead-threads=1:sliced-threads=0');
  args.push('-c:a', ...f.a, ...f.extra, '-y', out);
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
