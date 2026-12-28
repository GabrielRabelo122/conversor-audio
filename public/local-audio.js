// Conversão de áudio no próprio navegador: nada é enviado e é bem mais rápida que um servidor pequeno.
// Se o motor não carregar ou falhar, quem chama usa o servidor.
import { Engine, parseProgressTime } from './video/engine.js';
import { describeAudio, encodeArgs } from '/shared/media.js';
import { convertVideo } from './video/pipeline.js';
import { canSplit, planParts, partArgs, sliceFrames } from './mp3-parts.js';
import { pcmPeaks } from '/wave.js';

const PEAK_RATE = 4000;
const MAX_OUTPUT = 900e6; // a saída fica na memória do navegador

export class LocalUnavailable extends Error {}

export function createLocalAudio({ onStatus }) {
  const engine = new Engine({ onStatus });
  const queue = [];
  let current = null;  // conversão em andamento
  let waves = [];      // arquivos à espera da forma de onda
  let waving = null;
  let helpers = [];    // motores extras da conversão em paralelo

  const peaksArgs = ['-map', '0:a:0', '-vn', '-ac', '1', '-ar', String(PEAK_RATE), '-c:a', 'pcm_s16le', '-f', 's16le', '/onda'];

  async function readPeaks() {
    const raw = await engine.readFile('/onda');
    const copy = new Uint8Array(raw.length - (raw.length % 2));
    copy.set(raw.subarray(0, copy.length));
    return pcmPeaks(new Int16Array(copy.buffer), 1200).map(Math.round);
  }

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

  function requestPeaks(file, done) {
    waves.push({ file, done });
    pump();
  }

  function dropPeaks(file) {
    waves = waves.filter((w) => w.file !== file);
  }

  /** job: { file, plan, onUpdate, needPeaks, onPeaks }. Resolve com um Blob. */
  function convert(job) {
    return new Promise((resolve, reject) => {
      queue.push({ ...job, resolve, reject });
      // A conversão tem preferência sobre a forma de onda.
      if (waving) { waves.unshift(waving); waving.stopped = true; engine.cancel(); }
      pump();
    });
  }

  function cancel(file) {
    const i = queue.findIndex((q) => q.file === file);
    if (i >= 0) queue.splice(i, 1)[0].reject(new DOMException('Cancelado', 'AbortError'));
    if (current?.file === file) { current.cancelled = true; for (const h of helpers) h.cancel(); engine.cancel(); }
    if (waving?.file === file) { waving.stopped = true; engine.cancel(); }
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
      const m = await engine.mount(w.file);
      const r = await engine.exec(['-v', 'error', '-i', m.path, ...peaksArgs, '-y']);
      if (r.code === 0 && !w.stopped) w.done(await readPeaks());
      await engine.deleteFile('/onda');
      await engine.unmount(m.dir);
    } catch { /* sem forma de onda: tudo o mais funciona */ }
    waving = null;
    pump();
  }

  async function runVideo(job) {
    const t0 = performance.now();
    const bytes = await convertVideo(engine, job.file, job.video, {
      duration: job.duration,
      onProgress: (f) => job.onUpdate({ outSeconds: f * job.duration, speed: (f * job.duration) / ((performance.now() - t0) / 1000) }),
    });
    return new Blob([bytes], { type: { webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska' }[job.video.format] || 'video/mp4' });
  }

  /** MP3 em vários núcleos: cada motor faz um pedaço e os quadros são emendados sem costura. */
  async function runParts(job, count) {
    const parts = planParts(job.duration, job.plan.sampleRate, count);
    const done = parts.map(() => 0);
    const t0 = performance.now();
    helpers = parts.map(() => new Engine());
    try {
      const chunks = await Promise.all(parts.map(async (part, i) => {
        const e = helpers[i];
        const m = await e.mount(job.file);
        const r = await e.exec(['-v', 'error', '-stats', '-y', ...partArgs(job.plan, part, m.path, '/parte.mp3')], {
          onLine: (line) => {
            const t = parseProgressTime(line);
            if (t == null) return;
            done[i] = t;
            const sum = done.reduce((a, b) => a + b, 0);
            job.onUpdate({ outSeconds: sum, speed: sum / ((performance.now() - t0) / 1000) });
          },
        });
        if (r.code !== 0) throw new Error(r.log.slice(-300));
        return sliceFrames(await e.readFile('/parte.mp3'), part);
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
          ...(job.plan.keepCover ? ['-map', '1:v:0?', '-disposition:v:0', 'attached_pic'] : []),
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
    const count = canSplit(job.plan, job.meta, navigator.hardwareConcurrency || 1);
    if (count) {
      try {
        return await runParts(job, count);
      } catch (err) {
        if (job.cancelled) throw err; // senão, segue pelo caminho simples
      }
    }
    let m;
    try { m = await engine.mount(job.file); } catch (err) { throw new LocalUnavailable(err.message); }
    const out = `/saida.${job.plan.ext}`;
    const wantPeaks = job.needPeaks();
    const t0 = performance.now();
    try {
      const args = ['-v', 'error', '-stats', '-y', ...encodeArgs(job.plan, m.path, out), ...(wantPeaks ? peaksArgs : [])];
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
      if (wantPeaks) { dropPeaks(job.file); job.onPeaks(await readPeaks()); }
      return new Blob([bytes], { type: { mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', flac: 'audio/flac', wav: 'audio/wav' }[job.plan.ext] });
    } finally {
      if (!job.cancelled) {
        await engine.deleteFile(out);
        await engine.deleteFile('/onda');
        await engine.unmount(m.dir);
      }
    }
  }

  return { supports, describe, convert, cancel, requestPeaks };
}
