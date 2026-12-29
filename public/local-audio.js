// Conversão de áudio no próprio navegador: nada é enviado e é bem mais rápida que um servidor pequeno.
// Se o motor não carregar ou falhar, quem chama usa o servidor.
import { Engine, parseProgressTime } from './video/engine.js';
import { describeAudio, encodeArgs } from '/shared/media.js';
import { convertVideo, listen, canRemux } from './video/pipeline.js';
import { Native, Unsupported, sweepOutputs } from './video/native.js';
import { canSplit, planParts, partArgs, sliceFrames } from './mp3-parts.js';
import { pcmPeaks } from '/wave.js';

const PEAK_RATE = 4000;
const MAX_VIDEO = 1.5e9; // só no caminho compatível, em que o vídeo fica na memória
const MAX_OUTPUT = 900e6; // a saída fica na memória do navegador

export class LocalUnavailable extends Error {}

export function createLocalAudio({ onStatus }) {
  const engine = new Engine({ onStatus });
  const native = new Native();
  const waver = new Native();
  const queue = [];
  let current = null;  // conversão em andamento
  let waves = [];      // arquivos à espera da forma de onda
  let waving = null;
  let helpers = [];    // motores extras da conversão em paralelo

  /** O Opus deste motor derruba a aba; saídas enormes não cabem na memória. Nesses casos, servidor. */
  const supports = (plan) => plan.format !== 'opus' && plan.estimatedBytes < MAX_OUTPUT;

  async function describe(file) {
    const m = await engine.mount(file).catch((err) => { throw new LocalUnavailable(err.message); });
    try {
      const run = async (args) => (await engine.probe([...args, m.path])).text;
      const j = JSON.parse((await run(['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams'])) || '{}');
      const v = j.streams?.find((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
      if (!v) return await describeAudio(run);
      const audio = j.streams.some((s) => s.codec_type === 'audio');
      const meta = audio ? await describeAudio(run) : { duration: Number(j.format?.duration) || 0 };
      const acodec = j.streams.find((s) => s.codec_type === 'audio')?.codec_name;
      return { ...meta, hasAudio: audio, video: { vcodec: v.codec_name, acodec, width: v.width, height: v.height } };
    } finally {
      await engine.unmount(m.dir);
    }
  }

  function requestPeaks(file, duration, done) {
    waves.push({ file, duration, done });
    pump();
  }

  function dropPeaks(file) {
    waves = waves.filter((w) => w.file !== file);
  }

  /** job: { file, plan, meta, duration, video, onUpdate }. Resolve com um Blob. */
  function convert(job) {
    return new Promise((resolve, reject) => {
      queue.push({ ...job, resolve, reject });
      // A conversão tem preferência sobre a forma de onda.
      if (waving) { waves.unshift(waving); waving.stopped = true; waver.cancel(); engine.cancel(); }
      pump();
    });
  }

  function cancel(file) {
    const i = queue.findIndex((q) => q.file === file);
    if (i >= 0) queue.splice(i, 1)[0].reject(new DOMException('Cancelado', 'AbortError'));
    if (current?.file === file) { current.cancelled = true; for (const h of helpers) h.cancel(); native.cancel(); engine.cancel(); }
    if (waving?.file === file) { waving.stopped = true; waver.cancel(); engine.cancel(); }
    dropPeaks(file);
  }

  async function pump() {
    if (current || waving) return;
    if (queue.length) {
      current = queue.shift();
      try {
        current.resolve(await run(current));
      } catch (err) {
        current.reject(current.cancelled ? new DOMException('Cancelado', 'AbortError') : err);
      }
      current = null;
      return pump();
    }
    const w = waves.shift();
    if (!w) return;
    w.stopped = false;
    waving = w;
    try {
      const peaks = pcmPeaks(await listen(waver, engine, w.file, { len: w.duration, sr: PEAK_RATE }), 1200).map(Math.round);
      if (!w.stopped) w.done(peaks);
    } catch { /* sem forma de onda: tudo o mais funciona */ }
    waving = null;
    pump();
  }

  const reporter = (job) => {
    const t0 = performance.now();
    return (f) => job.onUpdate({ outSeconds: f * job.duration, speed: (f * job.duration) / ((performance.now() - t0) / 1000) });
  };

  async function runVideo(job) {
    const v = job.video;
    const { width = 1920, height = 1080 } = v.info;
    const small = Math.min(width, height);
    const h = v.height && v.height < small ? v.height : small;
    // Cerca de 0,1 bit por ponto da imagem a 30 quadros: boa qualidade em H.264, sem inflar um original já leve.
    const fair = Math.max(1.5e6, Math.min(4e7, width * height * (h / small) ** 2 * 30 * 0.13));
    const source = (job.file.size * 8) / Math.max(1, job.duration);
    try {
      const copy = canRemux(v.info, v);
      const make = (bitrate) => native.convert({ file: job.file, format: v.format, height: h < small ? h : 0, copy, audioBitrate: v.audioBitrate, bitrate }, { onProgress: reporter(job) });
      const bitrate = v.videoBitrate || Math.round(Math.min(fair, Math.max(1.5e6, source * 1.3)));
      const out = await make(bitrate);
      // Algumas placas de vídeo gastam mais do que foi pedido: refaz uma vez, com a taxa corrigida.
      if (v.limitBytes && out.size > v.limitBytes && !job.cancelled) return await make(Math.round(bitrate * (v.limitBytes / out.size) * 0.92));
      return out;
    } catch (err) {
      if (job.cancelled || !(err instanceof Unsupported)) throw err;
      console.info('Conversão pelo caminho compatível:', err.message);
    }
    if (job.file.size > MAX_VIDEO) throw new Error('Este vídeo é grande demais para converter neste navegador (limite de 1,5 GB aqui). Use o Chrome ou o Edge, ou escolha “Só o som”.');
    const bytes = await convertVideo(engine, job.file, v, { duration: job.duration, onProgress: reporter(job) });
    return new Blob([bytes], { type: { webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska' }[v.format] || 'video/mp4' });
  }

  /**
   * MP3 em vários núcleos: o som é lido pelos codecs do computador, cada motor codifica um pedaço por vez
   * e os quadros são emendados sem costura.
   */
  async function runParts(job, { count, engines }) {
    const { plan, duration } = job;
    const parts = planParts(duration, plan.sampleRate, count);
    const done = parts.map(() => 0);
    const chunks = [];
    const report = reporter(job);
    const show = () => report(Math.min(1, done.reduce((a, b) => a + b, 0) / duration));
    helpers = Array.from({ length: engines }, () => new Engine());
    let next = 0;
    try {
      await Promise.all(helpers.map(async (e) => {
        while (next < parts.length) {
          const i = next++;
          const part = parts[i];
          const len = part.length ?? Math.max(0.01, duration - part.start);
          const pcm = await native.pcm(job.file, { start: part.start, len, sr: plan.sampleRate, channels: plan.channels });
          if (job.cancelled) throw new Error('Cancelado.');
          await e.writeFile('/parte.pcm', new Uint8Array(pcm.buffer));
          const r = await e.exec(['-v', 'error', '-stats', '-y', ...partArgs(plan, '/parte.pcm', '/parte.mp3')], {
            onLine: (line) => { const t = parseProgressTime(line); if (t != null) { done[i] = t; show(); } },
          });
          if (r.code !== 0) throw new Error(r.log.slice(-300));
          chunks[i] = sliceFrames(await e.readFile('/parte.mp3'), part);
          done[i] = Math.max(done[i], len);
          show();
        }
      }));
      for (const h of helpers) h.cancel();
      const all = new Uint8Array(chunks.reduce((s, c) => s + c.length, 0));
      let at = 0;
      for (const c of chunks) { all.set(c, at); at += c.length; }
      // Junta capa e informações do original, sem recodificar.
      const m = await engine.mount(job.file);
      try {
        await engine.writeFile('/partes.mp3', all);
        const r = await engine.exec(['-v', 'error', '-y', '-i', '/partes.mp3', '-i', m.path, '-map', '0:a:0',
          ...(job.plan.keepCover && !job.meta.video ? ['-map', '1:v:0?', '-disposition:v:0', 'attached_pic'] : []),
          '-map_metadata', job.plan.keepMetadata ? '1' : '-1', '-c', 'copy', '-id3v2_version', '3', '-f', 'mp3', '/saida.mp3']);
        if (r.code !== 0) throw new Error(r.log.slice(-300));
        return new Blob([await engine.readFile('/saida.mp3')], { type: 'audio/mpeg' });
      } finally {
        await engine.deleteFile('/partes.mp3');
        await engine.deleteFile('/saida.mp3');
        await engine.unmount(m.dir);
      }
    } finally {
      for (const h of helpers) h.cancel();
      helpers = [];
    }
  }

  async function run(job) {
    if (job.video) return runVideo(job);
    const split = canSplit(job.plan, job.meta, navigator.hardwareConcurrency || 1);
    if (split) {
      try {
        return await runParts(job, split);
      } catch (err) {
        if (job.cancelled) throw err; // senão, segue pelo caminho simples
      }
    }
    let m;
    try { m = await engine.mount(job.file); } catch (err) { throw new LocalUnavailable(err.message); }
    const out = `/saida.${job.plan.ext}`;
    const t0 = performance.now();
    try {
      const args = ['-v', 'error', '-stats', '-y', ...encodeArgs(job.plan, m.path, out)];
      let r;
      try {
        r = await engine.exec(args, {
          onLine: (line) => {
            const t = parseProgressTime(line);
            if (t != null) job.onUpdate({ outSeconds: t, speed: t / ((performance.now() - t0) / 1000) });
          },
        });
      } catch (err) {
        throw job.cancelled ? err : new LocalUnavailable(err.message);
      }
      if (r.code !== 0) throw new LocalUnavailable(r.log.slice(-300));
      const bytes = await engine.readFile(out);
      return new Blob([bytes], { type: { mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', flac: 'audio/flac', wav: 'audio/wav' }[job.plan.ext] });
    } finally {
      if (!job.cancelled) {
        await engine.deleteFile(out);
        await engine.unmount(m.dir);
      }
    }
  }

  sweepOutputs();
  return { supports, describe, convert, cancel, requestPeaks };
}
