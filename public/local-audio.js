// Conversão de áudio no próprio navegador: nada é enviado e é bem mais rápida que um servidor pequeno.
// Se o motor não carregar ou falhar, quem chama usa o servidor.
import { Engine, parseProgressTime } from './video/engine.js';
import { describeAudio, encodeArgs } from '/shared/media.js';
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
      return await describeAudio(async (args) => (await engine.probe([...args, m.path])).text);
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
    if (current?.file === file) { current.cancelled = true; engine.cancel(); }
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

  async function run(job) {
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
