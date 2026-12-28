// Motor de vídeo no navegador: FFmpeg (WebAssembly) rodando num Worker, sem enviar nada para a internet.
// Os arquivos do usuário são montados com WORKERFS (leitura sob demanda, sem copiar tudo para a memória).
import { FFmpeg } from '../vendor/ffmpeg/index.js';

const CORE_URL = new URL('../vendor/ffmpeg-core-mt/ffmpeg-core.js', import.meta.url).href;
const WASM_URL = new URL('../vendor/ffmpeg-core-mt/ffmpeg-core.wasm', import.meta.url).href;

export class EngineError extends Error {
  constructor(message, { code = 'engine', log = '' } = {}) {
    super(message);
    this.name = 'EngineError';
    this.code = code;
    this.log = log;
  }
}

/**
 * O motor só tem 32 threads prontas; se um comando pedir mais, ele trava para sempre. O FFmpeg abre threads
 * conforme os núcleos do computador (decodificador, filtros e x264 somados), então o limite é explícito.
 */
export function boundThreads(args, cores = 4) {
  const out = ['-filter_threads', '2', '-filter_complex_threads', '2'];
  args.forEach((a, i) => {
    if (a === '-i') out.push('-threads', '2');
    if (i === args.length - 1) out.push('-threads', String(Math.max(1, Math.min(8, cores))));
    out.push(a);
  });
  return out;
}

export class Engine {
  #ff = null;
  #loading = null;
  #queue = Promise.resolve();
  #mountSeq = 0;
  #lines = [];
  #onLine = null;
  #cancelled = false;
  #mounts = new Map(); // mountPoint -> true

  constructor({ onStatus } = {}) {
    this.onStatus = onStatus || (() => {});
  }

  get ready() { return !!this.#ff; }

  async load() {
    if (this.#ff) return;
    if (this.#loading) return this.#loading;
    this.#loading = (async () => {
      const ff = new FFmpeg();
      ff.on('log', ({ type, message }) => {
        if (this.#lines.length > 4000) this.#lines.splice(0, 2000);
        this.#lines.push(message);
        if (this.#onLine) this.#onLine(message, type);
      });
      this.onStatus('Carregando o motor de vídeo (uma vez, ~32 MB)…');
      try {
        await ff.load({ coreURL: CORE_URL, wasmURL: WASM_URL });
      } catch (err) {
        try { ff.terminate(); } catch { /* já encerrado */ }
        throw new EngineError('Não foi possível carregar o motor de vídeo. Verifique a conexão e recarregue a página.', { code: 'load', log: String(err?.message || err) });
      }
      this.#ff = ff;
      this.onStatus('');
    })();
    try {
      await this.#loading;
    } finally {
      this.#loading = null;
    }
  }

  // Serializa as chamadas: o FFmpeg.wasm não aceita dois comandos ao mesmo tempo.
  #serial(fn) {
    const run = this.#queue.then(fn, fn);
    this.#queue = run.then(() => {}, () => {});
    return run;
  }

  /** Monta um File do usuário em /m<N>/<nome-seguro> e devolve o caminho. */
  mount(file, { name } = {}) {
    return this.#serial(async () => {
      await this.load();
      const dir = `/m${++this.#mountSeq}`;
      const ext = (/\.([a-z0-9]{1,5})$/i.exec(file.name || '') || [, 'bin'])[1].toLowerCase();
      const safe = name || `in.${ext}`;
      await this.#ff.createDir(dir);
      await this.#ff.mount('WORKERFS', { blobs: [{ name: safe, data: file }] }, dir);
      this.#mounts.set(dir, true);
      return { dir, path: `${dir}/${safe}` };
    });
  }

  unmount(dir) {
    return this.#serial(async () => {
      if (!this.#ff || !this.#mounts.has(dir)) return;
      this.#mounts.delete(dir);
      try { await this.#ff.unmount(dir); } catch { /* ignora */ }
      try { await this.#ff.deleteDir(dir); } catch { /* ignora */ }
    });
  }

  /**
   * Executa o ffmpeg. Devolve { code, log }. Lança EngineError se cancelado.
   * onLine(texto) recebe cada linha de log (útil para progresso).
   */
  exec(args, { onLine } = {}) {
    return this.#serial(async () => {
      await this.load();
      this.#lines = [];
      this.#cancelled = false;
      this.#onLine = onLine || null;
      let code;
      try {
        code = await this.#ff.exec(boundThreads(args, navigator.hardwareConcurrency));
      } catch (err) {
        if (this.#cancelled) throw new EngineError('Cancelado.', { code: 'cancelled' });
        throw new EngineError('O motor de vídeo parou de responder.', { code: 'crash', log: String(err?.message || err) });
      } finally {
        this.#onLine = null;
      }
      if (this.#cancelled) throw new EngineError('Cancelado.', { code: 'cancelled' });
      const log = this.#lines.join('\n');
      if (/Aborted\([^)]*(memory|OOM)|out of memory|memory access out of bounds|Cannot enlarge memory/i.test(log)) {
        throw new EngineError('Faltou memória no navegador para este arquivo. Tente um arquivo menor ou feche outras abas.', { code: 'memory', log });
      }
      return { code, log };
    });
  }

  /**
   * ffprobe: devolve { text, errors } com a saída padrão e as mensagens de erro.
   * (O ffprobe do WebAssembly não tem -o e devolve código diferente de zero mesmo com sucesso;
   * quem chama valida o conteúdo.)
   */
  probe(args) {
    return this.#serial(async () => {
      await this.load();
      this.#lines = [];
      const out = [];
      const errors = [];
      this.#onLine = (line, type) => { (type === 'stdout' ? out : errors).push(line); };
      try {
        await this.#ff.ffprobe(args);
      } catch (err) {
        throw new EngineError('Não foi possível ler o arquivo.', { code: 'probe', log: String(err?.message || err) });
      } finally {
        this.#onLine = null;
      }
      return { text: out.join('\n'), errors: errors.join('\n') };
    });
  }

  readFile(path) {
    return this.#serial(async () => this.#ff.readFile(path));
  }

  writeFile(path, data) {
    return this.#serial(async () => { await this.load(); return this.#ff.writeFile(path, data); });
  }

  /** Cria a pasta, se ainda não existir. */
  makeDir(path) {
    return this.#serial(async () => { await this.load(); try { await this.#ff.createDir(path); } catch { /* já existe */ } });
  }

  deleteFile(path) {
    return this.#serial(async () => { try { await this.#ff.deleteFile(path); } catch { /* ignora */ } });
  }

  /** Cancela o comando em andamento (reinicia o motor no próximo uso). */
  cancel() {
    if (!this.#ff) return;
    this.#cancelled = true;
    try { this.#ff.terminate(); } catch { /* ignora */ }
    this.#ff = null;
    this.#mounts.clear();
    this.#loading = null;
  }
}

/** Converte "HH:MM:SS.xx" do log do ffmpeg em segundos. */
export function parseClock(text) {
  const m = /(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(text);
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null;
}

/** Extrai o tempo processado ("time=00:01:02.50") de uma linha de progresso. */
export function parseProgressTime(line) {
  const m = /\btime=(\d+:\d{2}:\d{2}(?:\.\d+)?)/.exec(line);
  return m ? parseClock(m[1]) : null;
}
