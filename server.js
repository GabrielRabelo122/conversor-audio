import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore, HttpError, MAX_CONCURRENCY } from './lib/store.js';
import { checkFfmpeg } from './lib/ffmpeg.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIRS = { '/': path.join(ROOT, 'public'), '/shared/': path.join(ROOT, 'shared') };
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
  '.webp': 'image/webp',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
  '.md': 'text/markdown; charset=utf-8',
};
const AUDIO_MIME = {
  mp3: 'audio/mpeg', wav: 'audio/wav', aac: 'audio/aac', m4a: 'audio/mp4', flac: 'audio/flac',
  ogg: 'audio/ogg', opus: 'audio/ogg', oga: 'audio/ogg', mp4: 'video/mp4', mov: 'video/quicktime',
  webm: 'video/webm', mkv: 'video/x-matroska',
};

export function createServer({ workspace, port = 0, host = '127.0.0.1', driveBase } = {}) {
  const store = createStore({ workspace: workspace ?? path.join(os.tmpdir(), `conversor-audio-${process.pid}`), driveBase });
  const sweeper = setInterval(() => store.sweep().catch(() => {}), 10 * 60 * 1000);
  sweeper.unref();

  const server = http.createServer(async (req, res) => {
    try {
      await route(req, res, store);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error(err);
      if (!res.headersSent) sendJson(res, status, { error: err instanceof HttpError ? err.message : 'Erro interno.' });
      else res.destroy();
    }
  });
  server.requestTimeout = 0;   // uploads de 800 MB+ podem demorar
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 65_000;

  server.listen(port, host);
  const close = async () => {
    clearInterval(sweeper);
    await new Promise((r) => server.close(r));
    await store.shutdown();
  };
  return { server, store, close };
}

// Site oficial no Netlify. Outros endereços entram por ALLOWED_ORIGINS.
const SITE = 'https://comunicacao-conviva.netlify.app';

function allowedOrigins() {
  return `${SITE},${process.env.ALLOWED_ORIGINS || ''}`
    .split(',')
    .map((o) => o.trim().replace(/\/$/, ''))
    .filter(Boolean);
}

function safeHost(origin) {
  try {
    return new URL(origin).host;
  } catch {
    return null;
  }
}

async function route(req, res, store) {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  const method = req.method;

  // CORS: só origens listadas em ALLOWED_ORIGINS (ex.: o site no Netlify) podem chamar a API de outro domínio.
  const origin = req.headers.origin;
  const allowed = allowedOrigins();
  const originAllowed = !!origin && (allowed.includes(origin) || safeHost(origin) === req.headers.host);
  if (origin && originAllowed) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, Content-Range, Accept-Ranges, Content-Length');
  }
  if (method === 'OPTIONS') {
    if (origin && !originAllowed) throw new HttpError(403, 'Origem não permitida.');
    res.writeHead(204, {
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-File-Name, Range',
      'Access-Control-Max-Age': '600',
    });
    return res.end();
  }

  // Proteção contra requisições de outros sites (CSRF) em rotas que alteram estado.
  if (['POST', 'PUT', 'DELETE'].includes(method) && origin && !originAllowed) {
    throw new HttpError(403, 'Origem não permitida.');
  }

  if (method === 'GET' && p === '/api/health') {
    const ff = await checkFfmpeg();
    return sendJson(res, ff.ok ? 200 : 500, { ...ff, concurrency: MAX_CONCURRENCY });
  }

  if (method === 'POST' && p === '/api/files') {
    let name = 'audio';
    try {
      name = decodeURIComponent(req.headers['x-file-name'] || 'audio');
    } catch {
      throw new HttpError(400, 'Nome de arquivo inválido.');
    }
    const declared = Number(req.headers['content-length']) || 0;
    const file = await store.saveUpload(req, { name, declaredSize: declared });
    return sendJson(res, 201, { file });
  }

  // Envio em partes e retomável: o cliente guarda o id e só reenvia as partes que faltam.
  if (method === 'POST' && p === '/api/uploads') {
    const body = await readJson(req);
    const upload = await store.startUpload({ name: String(body.name || 'audio').slice(0, 300), size: Number(body.size) });
    return sendJson(res, 201, { upload });
  }

  const up = /^\/api\/uploads\/([0-9a-f-]{36})(?:(\/chunks\/(\d+)|\/complete))?$/.exec(p);
  if (up) {
    const id = up[1];
    if (method === 'GET' && !up[2]) return sendJson(res, 200, { upload: store.getUploadStatus(id) });
    if (method === 'PUT' && up[3] !== undefined) {
      return sendJson(res, 200, { upload: await store.writeChunk(id, Number(up[3]), req) });
    }
    if (method === 'POST' && up[2] === '/complete') return sendJson(res, 201, { file: await store.completeUpload(id) });
    if (method === 'DELETE' && !up[2]) {
      await store.abortUpload(id);
      return sendJson(res, 200, { ok: true });
    }
  }

  // Link do Google Drive: o servidor baixa o arquivo; o cliente acompanha pelo id.
  if (method === 'POST' && p === '/api/imports') {
    const body = await readJson(req);
    return sendJson(res, 201, { import: await store.startImport(String(body.url || '').slice(0, 2000), { anyMedia: body.anyMedia === true }) });
  }
  const imp = /^\/api\/imports\/([0-9a-f-]{36})$/.exec(p);
  if (imp) {
    if (method === 'GET') return sendJson(res, 200, { import: store.getImport(imp[1]) });
    if (method === 'DELETE') {
      await store.cancelImport(imp[1]);
      return sendJson(res, 200, { ok: true });
    }
  }

  let m = /^\/api\/imports\/([0-9a-f-]{36})\/data$/.exec(p);
  if (m && method === 'GET') return serveImportPart(req, res, store, m[1]);
  m = /^\/api\/files\/([0-9a-f-]{36})(\/audio|\/peaks)?$/.exec(p);
  if (m) {
    const id = m[1];
    if (method === 'DELETE' && !m[2]) {
      await store.removeFile(id);
      return sendJson(res, 200, { ok: true });
    }
    if (method === 'GET' && m[2] === '/peaks') return sendJson(res, 200, { peaks: await store.getPeaks(id) });
    if (method === 'GET' && m[2]) {
      const file = store.getFile(id);
      return serveMedia(req, res, file.inputPath, file.name, false);
    }
  }

  if (method === 'POST' && p === '/api/jobs') {
    const body = await readJson(req);
    const job = store.createJob(String(body.fileId || ''), body.settings || {});
    return sendJson(res, 201, { job });
  }

  m = /^\/api\/jobs\/([0-9a-f-]{36})(\/download|\/audio)?$/.exec(p);
  if (m) {
    const id = m[1];
    if (method === 'GET' && !m[2]) {
      const { job, file } = store.jobOf(id);
      return sendJson(res, 200, { job: store.publicJob(job, file) });
    }
    if (method === 'DELETE' && !m[2]) {
      store.cancelJob(id);
      return sendJson(res, 200, { ok: true });
    }
    if (method === 'GET' && m[2]) {
      const { job } = store.jobOf(id);
      if (job.status !== 'done') throw new HttpError(409, 'Conversão ainda não concluída.');
      const download = m[2] === '/download';
      return serveMedia(req, res, job.outputPath, job.outputName, download);
    }
  }

  if (method === 'GET' || method === 'HEAD') return serveStatic(req, res, p);
  throw new HttpError(404, 'Não encontrado.');
}

async function serveStatic(req, res, p) {
  const shared = p.startsWith('/shared/');
  const base = shared ? PUBLIC_DIRS['/shared/'] : PUBLIC_DIRS['/'];
  const relPath = shared ? p.slice('/shared/'.length) : (p === '/' ? 'index.html' : p.slice(1));
  const filePath = path.normalize(path.join(base, relPath));
  if (!filePath.startsWith(base + path.sep) && filePath !== base) throw new HttpError(404, 'Não encontrado.');
  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    throw new HttpError(404, 'Não encontrado.');
  }
  if (!stat.isFile()) throw new HttpError(404, 'Não encontrado.');
  // vendor/ só muda junto com a versão: o motor (32 MB) é baixado uma vez e fica guardado.
  const etag = `"${stat.size.toString(36)}-${Math.round(stat.mtimeMs).toString(36)}"`;
  const cache = p.startsWith('/vendor/') ? 'public, max-age=31536000, immutable' : 'no-cache';
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ETag: etag, 'Cache-Control': cache, 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cross-Origin-Opener-Policy': 'same-origin' });
    return res.end();
  }
  // Versão comprimida, criada na montagem da imagem (Dockerfile).
  let sendPath = filePath;
  let encoding = {};
  if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    const gz = await fsp.stat(`${filePath}.gz`).catch(() => null);
    if (gz) { sendPath = `${filePath}.gz`; stat = gz; encoding = { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' }; }
  }
  res.writeHead(200, {
    ...encoding,
    ETag: etag,
    'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': cache,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'self'; media-src 'self' blob:; img-src 'self' data: blob:; connect-src 'self' https:; object-src 'none'; base-uri 'none'",
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp',
  });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(sendPath).pipe(res);
}

// Serve áudio com suporte a Range (necessário para o player buscar posições em arquivos grandes).
// Trecho de um download do Drive que ainda está em andamento: o navegador recebe enquanto o servidor baixa.
async function serveImportPart(req, res, store, id) {
  const { path: file, received } = store.importData(id);
  const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
  const start = Number(m?.[1]);
  const end = Number(m?.[2]);
  if (!m || start > end || !file) return sendJson(res, 400, { error: 'Intervalo inválido.' });
  if (end >= received) return sendJson(res, 503, { error: 'Esta parte ainda não chegou.' });
  const fh = await fsp.open(file); // aberto aqui: o arquivo muda de nome quando o download termina
  res.writeHead(206, { 'Content-Type': 'application/octet-stream', 'Content-Length': end - start + 1, 'Cache-Control': 'private, no-store' });
  pipeStream(fh.createReadStream({ start, end }), res);
}

async function serveMedia(req, res, filePath, name, download) {
  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    throw new HttpError(404, 'Arquivo não encontrado.');
  }
  const ext = path.extname(filePath).slice(1).toLowerCase();
  const headers = {
    'Content-Type': AUDIO_MIME[ext] || 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(name)}`,
  };
  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!m || (m[1] === '' && m[2] === '')) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      return res.end();
    }
    let start;
    let end;
    if (m[1] === '') {
      const suffix = Number(m[2]);
      start = Math.max(0, stat.size - suffix);
      end = stat.size - 1;
    } else {
      start = Number(m[1]);
      end = m[2] === '' ? stat.size - 1 : Math.min(Number(m[2]), stat.size - 1);
    }
    if (start > end || start >= stat.size) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      return res.end();
    }
    res.writeHead(206, {
      ...headers,
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Content-Length': end - start + 1,
    });
    if (req.method === 'HEAD') return res.end();
    return pipeStream(fs.createReadStream(filePath, { start, end }), res);
  }
  res.writeHead(200, { ...headers, 'Content-Length': stat.size });
  if (req.method === 'HEAD') return res.end();
  return pipeStream(fs.createReadStream(filePath), res);
}

function pipeStream(stream, res) {
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (c) => {
      data += c;
      if (data.length > 64 * 1024) reject(new HttpError(413, 'Requisição grande demais.'));
    });
    req.on('end', () => {
      try {
        const value = JSON.parse(data || '{}');
        resolve(value && typeof value === 'object' ? value : {});
      } catch {
        reject(new HttpError(400, 'JSON inválido.'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

// Execução direta: node server.js
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const port = Number(process.env.PORT) || 4173;
  const host = process.env.HOST || '127.0.0.1';
  const ff = await checkFfmpeg();
  if (!ff.ok) {
    console.error(`Erro: ${ff.error} Instale o FFmpeg (ex.: sudo apt install ffmpeg) ou defina FFMPEG_PATH.`);
    process.exit(1);
  }
  const { close } = createServer({ port, host });
  const shutdown = async () => {
    await close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  console.log(`Conversor de Áudio em http://${host}:${port}  (FFmpeg ${ff.version})`);
}
