// Motor rápido: usa os codecs do próprio computador (WebCodecs), fora da tela principal.
// Quem chama é native.js. Se algo não for suportado, o FFmpeg em WebAssembly assume.
import { Input, ALL_FORMATS, BlobSource, AudioSampleSink, VideoSampleSink, Output, Mp4OutputFormat, MovOutputFormat, MkvOutputFormat, WebMOutputFormat, BufferTarget, StreamTarget, CanvasSource, EncodedPacketSink, EncodedVideoPacketSource, AudioSample, AudioSampleSource, Conversion, canEncodeVideo, canEncodeAudio } from '/vendor/mediabunny/mediabunny.min.js';
import { captionAt, drawCaption, fontFamily, logoSpot } from './captions.js';

const open = (file) => new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
/** Começo do arquivo. Horário negativo é só a folga do codificador de som: não conta. */
const startOf = async (input) => Math.max(0, await input.getFirstTimestamp());
const say = (f) => self.postMessage({ type: 'progress', f });

/** Passa-baixa (seno com janela de Blackman) para reduzir a taxa de amostragem sem chiado. */
function lowpass(ratio) {
  const half = Math.ceil(ratio * 8);
  const h = new Float32Array(half * 2 + 1);
  let sum = 0;
  for (let i = -half; i <= half; i++) {
    const x = i / ratio * 0.92;
    const w = 0.42 + 0.5 * Math.cos((Math.PI * i) / (half + 1)) + 0.08 * Math.cos((2 * Math.PI * i) / (half + 1));
    h[i + half] = (x ? Math.sin(Math.PI * x) / (Math.PI * x) : 1) * w;
    sum += h[i + half];
  }
  return { half, h: h.map((v) => v / sum) };
}

/**
 * Som de [start, end) em Int16. Cada pedaço entra pelo horário dele no arquivo, então falhas na gravação não deslocam o resto.
 * channels 1 mistura tudo em mono; 2 mantém o estéreo intercalado.
 */
async function readPcm(input, { start, end, sr, channels }, onProgress = () => {}) {
  const track = await input.getPrimaryAudioTrack();
  if (!track || !(await track.canDecode())) throw new Error('unsupported');
  const zero = await startOf(input);
  const sink = new AudioSampleSink(track);
  // Em AAC de celular (HE-AAC) a taxa do cabeçalho pode ser metade da real: vale a do som decodificado.
  const probe = await sink.getSample(Math.max(zero, zero + start)) || await sink.getSample(await track.getFirstTimestamp());
  const rate = probe?.sampleRate || await track.getSampleRate();
  probe?.close();
  const total = Math.round((end - start) * sr);
  const out = new Int16Array(total * channels);
  const ratio = rate / sr;
  const fir = ratio > 1.001 ? lowpass(ratio) : null;
  const pad = fir ? fir.half + 2 : 2;
  // Bloco de trabalho na taxa original, com folga dos dois lados para o filtro.
  const size = rate * 4;
  const buf = Array.from({ length: channels }, () => new Float32Array(size + pad * 2));
  let base = -pad; // índice (na taxa original, a partir de start) da primeira posição do bloco
  let done = 0; // amostras de saída prontas
  const emit = (upto) => {
    for (; done < total; done++) {
      const at = done * ratio;
      if (at + pad > upto) return;
      const i = Math.floor(at);
      const fr = at - i;
      const p = i - base;
      for (let c = 0; c < channels; c++) {
        const b = buf[c];
        let v = 0;
        if (fir) for (let k = -fir.half, n = 0; k <= fir.half; k++, n++) v += b[p + k] * fir.h[n];
        else v = b[p] + (b[p + 1] - b[p]) * fr;
        out[done * channels + c] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
      }
    }
  };
  let tmp = new Float32Array(0);
  let last = 0;
  const from = zero + start - pad / rate;
  for await (const s of sink.samples(Math.max(zero, from), zero + end + pad / rate)) {
    const n = s.numberOfFrames;
    const ch = s.numberOfChannels;
    const at = Math.round((s.timestamp - zero - start) * rate);
    if (tmp.length < n) tmp = new Float32Array(n);
    // Abre espaço: escreve o que já dá e anda com o bloco.
    if (at + n - base > buf[0].length) {
      emit(at);
      const keep = Math.max(base, Math.min(Math.floor(done * ratio) - pad, at - pad));
      const shift = keep - base;
      if (shift > 0) {
        for (const b of buf) { b.copyWithin(0, Math.min(shift, b.length)); b.fill(0, Math.max(0, b.length - shift)); }
        base = keep;
      }
    }
    const planes = Math.min(ch, channels === 1 ? ch : 2);
    const wide = channels === 2 && ch > 2; // 5.1: o centro (a voz) entra nos dois lados
    for (let c = 0; c < planes; c++) {
      s.copyTo(tmp.subarray(0, n), { planeIndex: c, format: 'f32-planar' });
      const gain = channels === 1 ? 1 / planes : wide ? 0.55 : 1;
      const into = channels === 1 ? [buf[0]] : planes === 1 ? buf : [buf[c]];
      for (const b of into) for (let i = Math.max(0, base - at), p = at - base; i < n && p + i < b.length; i++) b[p + i] = (channels === 1 && c > 0 ? b[p + i] : 0) + tmp[i] * gain;
    }
    if (wide) {
      s.copyTo(tmp.subarray(0, n), { planeIndex: 2, format: 'f32-planar' });
      for (const b of buf) for (let i = Math.max(0, base - at), p = at - base; i < n && p + i < b.length; i++) b[p + i] += tmp[i] * 0.45;
    }
    s.close();
    if (performance.now() - last > 150) { last = performance.now(); onProgress(Math.min(1, done / total)); }
  }
  emit(Infinity);
  return out;
}

async function pcm({ file, ...o }) {
  const input = open(file);
  try {
    const out = await readPcm(input, o, say);
    return { result: out, transfer: [out.buffer] };
  } finally { input.dispose(); }
}

/**
 * Corte pronto, só a imagem: enquadra, põe logo e legenda. Lê o vídeo uma vez e gera todas as versões juntas.
 * versions: [{ captions | null }]. Devolve um MP4 por versão.
 */
async function cut({ file, start, end, vertical, frame, width, height, bitrate, logo, font, fontKey, look, versions }) {
  const input = open(file);
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track || !(await track.canDecode()) || !(await canEncodeVideo('avc', { width, height, bitrate }))) throw new Error('unsupported');
    if (font) { const face = new FontFace(fontFamily(fontKey), font); await face.load(); self.fonts.add(face); }
    const mark = logo && await createImageBitmap(new Blob([logo], { type: 'image/png' }));
    const zero = await startOf(input);
    const outs = [];
    for (const v of versions) {
      const canvas = new OffscreenCanvas(width, height);
      const target = new BufferTarget();
      const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target });
      const source = new CanvasSource(canvas, { codec: 'avc', bitrate, keyFrameInterval: 2, latencyMode: 'quality' });
      output.addVideoTrack(source, { frameRate: undefined });
      await output.start();
      outs.push({ canvas, ctx: canvas.getContext('2d', { alpha: false }), target, output, source, captions: v.captions });
    }
    const sw = await track.getDisplayWidth();
    const sh = await track.getDisplayHeight();
    // Em pé: recorta uma coluna 9:16. Deitado: cabe inteiro, com faixas se precisar.
    const k = vertical ? Math.max(width / sw, height / sh) : Math.min(width / sw, height / sh);
    const [dw, dh] = [sw * k, sh * k];
    const dx = vertical ? (width - dw) * frame : (width - dw) / 2;
    const dy = (height - dh) / 2;
    const spot = logoSpot(vertical);
    const lw = Math.round(width * spot.width);
    const len = end - start;
    const design = vertical ? 1080 : 1920;
    let prev = -1;
    let told = 0;
    for await (const s of new VideoSampleSink(track).samples(zero + start, zero + end)) {
      const t = Math.max(0, s.timestamp - zero - start);
      // Acima de 30 quadros por segundo não muda nada numa pregação, só demora mais.
      if (t >= len || (prev >= 0 && t - prev < 1 / 31)) { s.close(); continue; }
      const gap = prev < 0 ? 0 : t;
      const base = outs[0];
      base.ctx.fillStyle = '#000'; base.ctx.fillRect(0, 0, width, height);
      base.ctx.imageSmoothingQuality = 'high';
      s.draw(base.ctx, dx, dy, dw, dh);
      if (mark) base.ctx.drawImage(mark, width - lw - Math.round(width * spot.right), Math.round(height * spot.top), lw, (lw * mark.height) / mark.width);
      const next = Math.min(len - gap, Math.max(s.duration || 0, 1 / 60));
      s.close();
      for (const o of outs.slice(1)) o.ctx.drawImage(base.canvas, 0, 0);
      for (const o of outs) {
        const c = o.captions && captionAt(o.captions, t);
        if (c) { o.ctx.save(); o.ctx.scale(width / design, width / design); drawCaption(o.ctx, c, t, { vertical, look }); o.ctx.restore(); }
      }
      await Promise.all(outs.map((o) => o.source.add(gap, next)));
      prev = t;
      if (performance.now() - told > 120) { told = performance.now(); say(Math.min(1, t / len)); }
    }
    if (prev < 0) throw new Error('Este trecho não tem imagem.');
    await Promise.all(outs.map((o) => o.output.finalize()));
    const result = outs.map((o) => o.target.buffer);
    return { result, transfer: result };
  } finally { input.dispose(); }
}

/** Arquivo temporário no disco do navegador: o vídeo não precisa caber na memória. */
async function diskTarget(name) {
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle('saidas', { create: true });
  const handle = await dir.getFileHandle(name, { create: true });
  const disk = await handle.createSyncAccessHandle(); // escreve direto no arquivo, sem cópia no final
  const stream = new WritableStream({
    write({ data, position }) { if (disk.write(data, { at: position }) !== data.byteLength) throw new Error('Faltou espaço no disco para guardar o vídeo.'); },
    close() { disk.flush(); disk.close(); },
    abort() { disk.close(); },
  });
  return { target: new StreamTarget(stream, { chunked: true, chunkSize: 8 << 20 }), file: () => handle.getFile() };
}

/** Vídeo inteiro com o som da mesa: a imagem é copiada sem recodificar; só o som é refeito. */
async function whole({ file, sound, sync, duration, name, codec = 'aac' }) {
  const input = open(file);
  const other = open(sound);
  try {
    const track = await input.getPrimaryVideoTrack();
    const vcodec = await track?.getCodec();
    if (!['avc', 'hevc', 'av1', 'vp9'].includes(vcodec) || !(await canEncodeAudio(codec, { numberOfChannels: 2, sampleRate: 48000, bitrate: 192000 }))) throw new Error('unsupported');
    const zero = await startOf(input);
    const disk = await diskTarget(name);
    const output = new Output({ format: new Mp4OutputFormat({ fastStart: false }), target: disk.target });
    const video = new EncodedVideoPacketSource(vcodec);
    const audio = new AudioSampleSource({ codec, bitrate: 192000 });
    output.addVideoTrack(video, { rotation: await track.getRotation() });
    output.addAudioTrack(audio);
    await output.start();
    let vt = 0;
    let at = 0;
    const report = () => say(Math.min(vt, at) / duration);
    const picture = async () => {
      const meta = { decoderConfig: await track.getDecoderConfig() };
      for await (const p of new EncodedPacketSink(track).packets()) {
        await video.add(p.clone({ timestamp: Math.max(0, p.timestamp - zero) }), meta);
        vt = p.timestamp - zero;
      }
      video.close(); vt = duration;
    };
    const sing = async () => {
      const rate = sync.rate || 1;
      const STEP = 20;
      for (; at < duration; at = Math.min(duration, at + STEP)) {
        const len = Math.min(STEP, duration - at);
        const from = sync.offsetSec + rate * at;
        const data = await readPcm(other, { start: from, end: from + rate * len, sr: 48000 / rate, channels: 2 });
        const s = new AudioSample({ data, format: 's16', numberOfChannels: 2, sampleRate: 48000, timestamp: at });
        await audio.add(s); s.close();
        report();
      }
      audio.close();
    };
    await Promise.all([picture(), sing()]);
    await output.finalize();
    return { result: await disk.file() };
  } finally { input.dispose(); other.dispose(); }
}

const FORMATS = { mp4: Mp4OutputFormat, mov: MovOutputFormat, mkv: MkvOutputFormat, webm: WebMOutputFormat };

/** Troca de formato ou de tamanho. O que já serve é copiado; o resto usa o codificador do computador. */
async function convert({ file, format, height, bitrate, audioBitrate = 160000, copy, name }) {
  const input = open(file);
  try {
    const disk = await diskTarget(name);
    const output = new Output({ format: format === 'mp4' ? new Mp4OutputFormat({ fastStart: false }) : new FORMATS[format](), target: disk.target });
    // `height` é o lado menor: vídeo em pé diminui pela largura.
    let size = {};
    if (height && !copy) {
      const t = await input.getPrimaryVideoTrack();
      const [w, h] = [await t.getDisplayWidth(), await t.getDisplayHeight()];
      if (Math.min(w, h) > height) size = w < h ? { width: height } : { height };
    }
    const video = copy ? {} : { codec: format === 'webm' ? 'vp8' : 'avc', bitrate, ...size };
    const conv = await Conversion.init({ input, output, video, audio: audioBitrate ? { bitrate: audioBitrate } : {}, showWarnings: false });
    // Perder o som ou a imagem nunca é aceitável: nesse caso o FFmpeg faz.
    const lost = conv.discardedTracks.filter((d) => ['video', 'audio'].includes(d.track.type) && d.reason !== 'max_track_count_of_type_reached' && d.reason !== 'max_track_count_reached');
    if (!conv.isValid || lost.length || !conv.utilizedTracks.some((x) => x.type === 'video')) throw new Error('unsupported');
    conv.onProgress = say;
    await conv.execute();
    return { result: await disk.file() };
  } finally { input.dispose(); }
}

const JOBS = { pcm, cut, whole, convert };
self.onmessage = async ({ data }) => {
  try {
    const { result, transfer } = await JOBS[data.job](data);
    self.postMessage({ type: 'done', result }, transfer || []);
  } catch (err) {
    self.postMessage({ type: 'error', message: String(err?.message || err) });
  }
};
