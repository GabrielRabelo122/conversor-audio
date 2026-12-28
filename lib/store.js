import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { probe, buildArgs, runEncode, readPeaks, MediaError, CancelledError } from './ffmpeg.js';
import { parseDriveLink, downloadDrive, DriveError } from './drive.js';
import { outputName } from '../shared/media.js';
import { planFromMeta, FORMATS } from '../shared/planner.js';

export const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_BYTES) || 4 * 1024 ** 3;
export const MAX_CONCURRENCY = Number(process.env.MAX_CONCURRENCY) || Math.max(1, Math.min(3, Math.floor(os.cpus().length / 2)));
const TTL_MS = (Number(process.env.FILE_TTL_HOURS) || 6) * 3600 * 1000;
// Tamanho de cada parte no envio em partes (retomável). 8 MB: poucas requisições e pouco a refazer se cair.
export const CHUNK_BYTES = 8 * 1024 * 1024;

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function createStore({ workspace, driveBase }) {
  const files = new Map();
  const uploads = new Map(); // envios em partes em andamento
  const imports = new Map(); // downloads do Google Drive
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

  // ---- envio em partes, retomável ----
  async function startUpload({ name, size }) {
    if (!Number.isFinite(size) || size <= 0) throw new HttpError(400, 'Arquivo vazio.');
    if (size > MAX_UPLOAD_BYTES) {
      throw new HttpError(413, `Arquivo maior que o limite de ${Math.round(MAX_UPLOAD_BYTES / 1024 ** 3)} GB.`);
    }
    await ensureDiskSpace(workspace, size);
    const id = randomUUID();
    const dir = path.join(workspace, id);
    await fsp.mkdir(dir, { mode: 0o700 });
    const tmp = path.join(dir, 'upload.part');
    await fsp.writeFile(tmp, Buffer.alloc(0), { flag: 'wx' });
    const up = {
      id, dir, tmp, name: name || 'audio', size,
      chunks: Math.ceil(size / CHUNK_BYTES), received: new Set(), touchedAt: Date.now(), writing: 0,
    };
    uploads.set(id, up);
    return uploadStatus(up);
  }

  function uploadStatus(up) {
    return { id: up.id, size: up.size, chunkSize: CHUNK_BYTES, chunks: up.chunks, received: [...up.received].sort((a, b) => a - b) };
  }

  function getUpload(id) {
    const up = uploads.get(id);
    if (!up) throw new HttpError(404, 'Envio não encontrado. Escolha o arquivo de novo.');
    up.touchedAt = Date.now();
    return up;
  }

  function getUploadStatus(id) {
    return uploadStatus(getUpload(id));
  }

  // Grava uma parte na posição certa. Repetir a mesma parte é seguro (sobrescreve igual).
  async function writeChunk(id, index, req) {
    const up = getUpload(id);
    if (!Number.isInteger(index) || index < 0 || index >= up.chunks) throw new HttpError(400, 'Parte inválida.');
    const expected = Math.min(CHUNK_BYTES, up.size - index * CHUNK_BYTES);
    if (Number(req.headers['content-length']) !== expected) throw new HttpError(400, 'Tamanho da parte não confere.');
    const body = await readBody(req, expected);
    if (body.length !== expected) throw new HttpError(400, 'Parte incompleta.');
    up.writing++;
    let fh = null;
    try {
      fh = await fsp.open(up.tmp, 'r+');
      await fh.write(body, 0, body.length, index * CHUNK_BYTES);
    } catch {
      throw new HttpError(500, 'Falha ao gravar a parte.');
    } finally {
      if (fh) await fh.close();
      up.writing--;
    }
    up.received.add(index);
    up.touchedAt = Date.now();
    return uploadStatus(up);
  }

  async function completeUpload(id) {
    const up = getUpload(id);
    if (up.received.size !== up.chunks) throw new HttpError(409, 'Ainda faltam partes do arquivo.');
    const st = await fsp.stat(up.tmp);
    if (st.size !== up.size) throw new HttpError(409, 'Arquivo incompleto. Envie de novo.');
    const inputPath = path.join(up.dir, `input${extOf(up.name)}`);
    await fsp.rename(up.tmp, inputPath);
    uploads.delete(id);
    return registerUpload({ id: up.id, dir: up.dir, inputPath, name: up.name, size: up.size });
  }

  async function abortUpload(id) {
    const up = uploads.get(id);
    if (!up) return;
    uploads.delete(id);
    await fsp.rm(up.dir, { recursive: true, force: true });
  }

  async function registerUpload({ id, dir, inputPath, name, size, anyMedia }) {
    try {
      const meta = await probe(inputPath).catch((err) => { if (anyMedia) return null; throw err; });
      const file = { id, dir, inputPath, name: sanitizeName(name), size, meta, createdAt: Date.now(), touchedAt: Date.now() };
      files.set(id, file);
      return publicFile(file);
    } catch (err) {
      await fsp.rm(dir, { recursive: true, force: true });
      if (err instanceof MediaError) throw new HttpError(422, err.message);
      throw new HttpError(500, 'Falha ao salvar o arquivo.');
    }
  }

  // ---- importação do Google Drive: o servidor baixa o arquivo direto ----
  // anyMedia: aceita também vídeo sem som (as ferramentas de vídeo processam no navegador).
  async function startImport(text, { anyMedia = false } = {}) {
    let link;
    try {
      link = parseDriveLink(text);
    } catch (err) {
      throw new HttpError(err.status || 400, err.message);
    }
    const id = randomUUID();
    const imp = {
      id, dir: path.join(workspace, id), status: 'downloading', name: null, received: 0, total: null,
      file: null, error: null, abort: new AbortController(), touchedAt: Date.now(),
    };
    await fsp.mkdir(imp.dir, { mode: 0o700 });
    imports.set(id, imp);
    imp.promise = runImport(imp, link, anyMedia);
    return publicImport(imp);
  }

  async function runImport(imp, link, anyMedia) {
    try {
      const tmp = path.join(imp.dir, 'drive.part');
      imp.path = tmp;
      const size = await downloadDrive(link, tmp, {
        base: driveBase, signal: imp.abort.signal, maxBytes: MAX_UPLOAD_BYTES,
        onInfo: async ({ name, total }) => {
          imp.name = sanitizeName(name || 'audio-do-drive');
          imp.total = total;
          if (total > MAX_UPLOAD_BYTES) {
            throw new HttpError(413, `Arquivo maior que o limite de ${Math.round(MAX_UPLOAD_BYTES / 1024 ** 3)} GB.`);
          }
          if (total) await ensureDiskSpace(workspace, total);
        },
        onProgress: (received) => { imp.received = received; imp.touchedAt = Date.now(); },
      });
      const inputPath = path.join(imp.dir, `input${extOf(imp.name)}`);
      await fsp.rename(tmp, inputPath);
      imp.path = inputPath;
      const file = await registerUpload({ id: imp.id, dir: imp.dir, inputPath, name: imp.name, size, anyMedia });
      if (imp.abort.signal.aborted) return void await removeFile(imp.id);
      imp.file = file;
      imp.status = 'done';
    } catch (err) {
      await fsp.rm(imp.dir, { recursive: true, force: true });
      imp.status = 'error';
      const known = err instanceof HttpError || err instanceof DriveError;
      imp.error = known ? err.message : 'Falha ao baixar o arquivo do Drive.';
      if (!known && !imp.abort.signal.aborted) console.error(err);
    }
  }

  function getImport(id) {
    const imp = imports.get(id);
    if (!imp) throw new HttpError(404, 'Importação não encontrada. Cole o link de novo.');
    imp.touchedAt = Date.now();
    return publicImport(imp);
  }

  // Caminho do arquivo para ler o que já chegou, mesmo com o download em andamento.
  function importData(id) {
    const imp = imports.get(id);
    if (!imp) throw new HttpError(404, 'Importação não encontrada. Cole o link de novo.');
    imp.touchedAt = Date.now();
    return { path: imp.path, received: imp.received };
  }

  // Cancela o download; se já terminou, remove o arquivo.
  async function cancelImport(id) {
    const imp = imports.get(id);
    if (!imp) return;
    imports.delete(id);
    imp.abort.abort();
    await imp.promise;
    await removeFile(id);
  }

  function publicImport(imp) {
    return {
      id: imp.id, status: imp.status, name: imp.name, received: imp.received, total: imp.total,
      file: imp.file, error: imp.error,
    };
  }

  function getFile(id) {
    const file = files.get(id);
    if (!file) throw new HttpError(404, 'Arquivo não encontrado. Envie novamente.');
    file.touchedAt = Date.now();
    return file;
  }

  // Forma de onda: uma por vez, calculada uma única vez por arquivo.
  let peaksQueue = Promise.resolve();
  function getPeaks(id) {
    const file = getFile(id);
    if (!file.peaks) {
      file.peaksAbort = new AbortController();
      const signal = file.peaksAbort.signal;
      file.peaks = peaksQueue.then(async () => {
        // A conversão tem preferência: a onda espera o processador ficar livre.
        while (running || queue.length) await sleep(300, undefined, { signal, ref: false });
        signal.throwIfAborted();
        return readPeaks(file.inputPath, file.meta?.duration, { signal });
      });
      peaksQueue = file.peaks.catch(() => {});
    }
    return file.peaks.catch(() => { throw new HttpError(422, 'Não foi possível ler a forma de onda.'); });
  }

  async function removeFile(id) {
    const file = files.get(id);
    if (!file) return;
    file.peaksAbort?.abort();
    for (const job of jobs.values()) {
      if (job.fileId === id && (job.status === 'queued' || job.status === 'running')) cancelJob(job.id);
    }
    files.delete(id);
    await fsp.rm(file.dir, { recursive: true, force: true });
  }

  function createJob(fileId, settings) {
    const file = getFile(fileId);
    if (!file.meta) throw new HttpError(422, 'O arquivo não tem faixa de áudio.');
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
    for (const up of [...uploads.values()]) {
      if (up.writing === 0 && now - up.touchedAt > TTL_MS) await abortUpload(up.id);
    }
    for (const imp of [...imports.values()]) {
      if (imp.status !== 'downloading' && now - imp.touchedAt > TTL_MS) imports.delete(imp.id);
    }
    for (const file of [...files.values()]) {
      const busy = [...jobs.values()].some((j) => j.fileId === file.id && (j.status === 'queued' || j.status === 'running'));
      if (!busy && now - file.touchedAt > TTL_MS) await removeFile(file.id);
    }
  }

  async function shutdown() {
    for (const job of jobs.values()) cancelJob(job.id);
    for (const imp of imports.values()) imp.abort.abort();
    for (const file of files.values()) file.peaksAbort?.abort();
    await peaksQueue;
    await Promise.all([...imports.values()].map((imp) => imp.promise));
    await fsp.rm(workspace, { recursive: true, force: true });
  }

  return {
    saveUpload, startUpload, getUploadStatus, writeChunk, completeUpload, abortUpload,
    startImport, getImport, importData, cancelImport, getPeaks, getFile, removeFile, createJob, getJob, cancelJob, jobOf, sweep, shutdown, publicFile, publicJob, files, jobs,
  };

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

// Lê o corpo inteiro de uma parte (no máximo max bytes).
function readBody(req, max) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > max) {
        reject(new HttpError(413, 'Parte maior que o esperado.'));
        req.destroy();
        return;
      }
      parts.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(parts, total)));
    req.on('error', () => reject(new HttpError(400, 'Envio interrompido.')));
    req.on('close', () => { if (!req.complete) reject(new HttpError(400, 'Envio interrompido.')); });
  });
}
