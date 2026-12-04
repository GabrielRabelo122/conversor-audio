import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { probe, buildArgs, runEncode, MediaError, CancelledError } from './ffmpeg.js';
import { planFromMeta, FORMATS } from '../shared/planner.js';

export const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_BYTES) || 4 * 1024 ** 3;
export const MAX_CONCURRENCY = Number(process.env.MAX_CONCURRENCY) || Math.max(1, Math.min(3, Math.floor(os.cpus().length / 2)));
const TTL_MS = (Number(process.env.FILE_TTL_HOURS) || 6) * 3600 * 1000;

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function createStore({ workspace }) {
  const files = new Map();
  const jobs = new Map();
  const queue = [];
  let running = 0;

  fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });

  // Recebe o corpo bruto em streaming direto para o disco (memória constante).
  async function saveUpload(req, { name, declaredSize }) {
    const id = randomUUID();
    const dir = path.join(workspace, id);
    const ext = extOf(name);
    const inputPath = path.join(dir, `input${ext}`);
    await fsp.mkdir(dir, { mode: 0o700 });

    await ensureDiskSpace(workspace, declaredSize);
    if (declaredSize > MAX_UPLOAD_BYTES) {
      await fsp.rm(dir, { recursive: true, force: true });
      throw new HttpError(413, `Arquivo maior que o limite de ${Math.round(MAX_UPLOAD_BYTES / 1024 ** 3)} GB.`);
    }

    let received = 0;
    try {
      await new Promise((resolve, reject) => {
        const out = fs.createWriteStream(inputPath, { flags: 'wx' });
        req.on('data', (chunk) => {
          received += chunk.length;
          if (received > MAX_UPLOAD_BYTES) {
            req.destroy();
            out.destroy();
            reject(new HttpError(413, 'Arquivo maior que o limite permitido.'));
          }
        });
        req.on('aborted', () => { out.destroy(); reject(new HttpError(400, 'Envio interrompido.')); });
        out.on('error', reject);
        out.on('finish', resolve);
        req.pipe(out);
      });
      if (received === 0) throw new HttpError(400, 'Arquivo vazio.');
      const meta = await probe(inputPath);
      const file = {
        id, dir, inputPath, name: sanitizeName(name), size: received, meta,
        createdAt: Date.now(), touchedAt: Date.now(),
      };
      files.set(id, file);
      return publicFile(file);
    } catch (err) {
      await fsp.rm(dir, { recursive: true, force: true });
      if (err instanceof MediaError) throw new HttpError(422, err.message);
      if (err instanceof HttpError) throw err;
      throw new HttpError(500, 'Falha ao salvar o arquivo.');
    }
  }

  function getFile(id) {
    const file = files.get(id);
    if (!file) throw new HttpError(404, 'Arquivo não encontrado. Envie novamente.');
    file.touchedAt = Date.now();
    return file;
  }

  async function removeFile(id) {
    const file = files.get(id);
    if (!file) return;
    for (const job of jobs.values()) {
      if (job.fileId === id && (job.status === 'queued' || job.status === 'running')) cancelJob(job.id);
    }
    files.delete(id);
    await fsp.rm(file.dir, { recursive: true, force: true });
  }

  function createJob(fileId, settings) {
    const file = getFile(fileId);
    const plan = buildPlan(file.meta, settings);
    const id = randomUUID();
    const outDir = path.join(file.dir, 'out');
    const job = {
      id, fileId, status: 'queued', progress: 0, speed: null, error: null,
      plan, outputName: outputName(file.name, plan.ext, settings),
      outputPath: path.join(outDir, `${id}.${plan.ext}`),
      outputSize: null, createdAt: Date.now(), finishedAt: null, cancel: null,
    };
    jobs.set(id, job);
    queue.push(job);
    pump();
    return publicJob(job, file);
  }

  function getJob(id) {
    const job = jobs.get(id);
    if (!job) throw new HttpError(404, 'Conversão não encontrada.');
    return job;
  }

  function cancelJob(id) {
    const job = jobs.get(id);
    if (!job) return;
    if (job.status === 'queued') {
      queue.splice(queue.indexOf(job), 1);
      job.status = 'cancelled';
    } else if (job.status === 'running') {
      job.cancelRequested = true;
      job.cancel?.();
    }
  }

  async function pump() {
    while (running < MAX_CONCURRENCY && queue.length) {
      const job = queue.shift();
      running++;
      run(job).finally(() => {
        running--;
        pump();
      });
    }
  }

  async function run(job) {
    const file = files.get(job.fileId);
    if (!file) { job.status = 'error'; job.error = 'Arquivo removido.'; return; }
    job.status = 'running';
    job.startedAt = Date.now();
    try {
      await fsp.mkdir(path.dirname(job.outputPath), { recursive: true, mode: 0o700 });
      const tmp = `${job.outputPath}.part`;
      const args = buildArgs(job.plan, file.inputPath, tmp);
      const enc = runEncode(args, {
        durationSec: file.meta.duration,
        onProgress: ({ fraction, speed }) => {
          job.progress = fraction;
          job.speed = speed;
        },
      });
      job.cancel = enc.cancel;
      await enc.promise;
      if (job.cancelRequested) throw new CancelledError();
      await fsp.rename(tmp, job.outputPath);
      job.outputSize = (await fsp.stat(job.outputPath)).size;
      job.progress = 1;
      job.status = 'done';
    } catch (err) {
      await fsp.rm(`${job.outputPath}.part`, { force: true });
      if (err instanceof CancelledError) {
        job.status = 'cancelled';
      } else {
        job.status = 'error';
        job.error = err instanceof MediaError ? err.message : 'Erro inesperado durante a conversão.';
        if (!(err instanceof MediaError)) console.error(err);
      }
    } finally {
      job.finishedAt = Date.now();
      job.cancel = null;
    }
  }

  function jobOf(id) {
    const job = getJob(id);
    return { job, file: files.get(job.fileId) };
  }

  async function sweep() {
    const now = Date.now();
    for (const file of [...files.values()]) {
      const busy = [...jobs.values()].some((j) => j.fileId === file.id && (j.status === 'queued' || j.status === 'running'));
      if (!busy && now - file.touchedAt > TTL_MS) await removeFile(file.id);
    }
  }

  async function shutdown() {
    for (const job of jobs.values()) cancelJob(job.id);
    await fsp.rm(workspace, { recursive: true, force: true });
  }

  return { saveUpload, getFile, removeFile, createJob, getJob, cancelJob, jobOf, sweep, shutdown, publicFile, publicJob, files, jobs };

  function publicFile(file) {
    return {
      id: file.id, name: file.name, size: file.size, meta: file.meta,
    };
  }

  function publicJob(job, file) {
    return {
      id: job.id, fileId: job.fileId, status: job.status, progress: job.progress,
      speed: job.speed, error: job.error, plan: job.plan, outputName: job.outputName,
      outputSize: job.outputSize, inputName: file?.name ?? null,
      durationSec: file?.meta.duration ?? 0,
      startedAt: job.startedAt ?? null, finishedAt: job.finishedAt,
    };
  }
}

export function buildPlan(meta, settings) {
  if (!FORMATS[settings.format]) throw new HttpError(400, 'Formato de saída inválido.');
  const targetMB = settings.targetMB == null || settings.targetMB === '' ? null : Number(settings.targetMB);
  if (targetMB !== null && !(targetMB > 0 && targetMB <= 100000)) {
    throw new HttpError(400, 'Tamanho alvo inválido.');
  }
  try {
    return planFromMeta(meta, settings);
  } catch (err) {
    throw new HttpError(400, err.message);
  }
}

function outputName(name, ext, settings) {
  const base = name.replace(/\.[^.]+$/, '') || 'audio';
  const suffix = settings.targetMB ? ' (compactado)' : ' (convertido)';
  return `${base}${suffix}.${ext}`;
}

function extOf(name) {
  const m = /\.([a-z0-9]{1,8})$/i.exec(String(name || ''));
  return m ? `.${m[1].toLowerCase()}` : '.bin';
}

// Remove caminhos e caracteres de controle; mantém acentos.
export function sanitizeName(name) {
  const base = path.basename(String(name || 'audio')).replace(/[\u0000-\u001f\u007f"\\/]/g, '').trim();
  return (base || 'audio').slice(0, 180);
}

async function ensureDiskSpace(dir, needed) {
  try {
    const st = await fsp.statfs(dir);
    const free = Number(st.bavail) * Number(st.bsize);
    if (free < needed * 2.2) {
      throw new HttpError(507, 'Espaço insuficiente em disco para processar este arquivo.');
    }
  } catch (err) {
    if (err instanceof HttpError) throw err;
  }
}
