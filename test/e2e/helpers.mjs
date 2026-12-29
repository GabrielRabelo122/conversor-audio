// Apoio dos testes de tela: servidor, Drive de mentira e navegador.
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../../server.js';

// O motor de legenda de verdade tem 250 MB: nos testes de tela ele já está "baixado".
const MODEL = 'export const getModel = async () => {}; export const modelProgress = () => null; export const onModel = () => {};';

export const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');
export const ff = (...a) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...a]);
export const probe = (f) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', f]).toString());
export const link = (id) => `https://drive.google.com/file/d/${id}/view?usp=sharing`;

/** driveFiles: { parteDoId: { path, name, type, slow } }. Ids com "privado" pedem login. */
export async function setup(name, driveFiles = {}) {
  let chromium;
  try {
    ({ chromium } = createRequire(import.meta.url)('playwright'));
  } catch {
    console.log('Playwright não instalado: pulando testes de interface.');
    process.exit(0);
  }
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), `conviva-${name}-`));
  const drive = http.createServer((req, res) => {
    const hit = Object.entries(driveFiles).find(([k]) => req.url.includes(k));
    if (!hit) { res.writeHead(302, { Location: 'https://accounts.google.com/' }); return res.end(); }
    const f = hit[1];
    const data = fs.readFileSync(f.path);
    res.writeHead(200, { 'Content-Type': f.type, 'Content-Length': data.length, 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}` });
    const half = f.slow ? Math.floor(data.length * 0.6) : data.length;
    res.write(data.subarray(0, half));
    setTimeout(() => res.end(data.subarray(half)), f.slow || 0);
  });
  await new Promise((r) => drive.listen(0, '127.0.0.1', r));
  const srv = createServer({ workspace: path.join(ws, 'srv'), driveBase: `http://127.0.0.1:${drive.address().port}` });
  await new Promise((r) => (srv.server.listening ? r() : srv.server.once('listening', r)));
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
  let failed = 0;
  const errors = [];
  const t = {
    ws, srv, browser, errors, base: `http://127.0.0.1:${srv.server.address().port}`,
    file: (n) => path.join(ws, n),
    check(label, ok, extra = '') { if (!ok) failed++; console.log(`${ok ? 'ok ' : 'FALHOU'} ${label} ${extra}`); },
    async page(url = '/', viewport = { width: 1280, height: 860 }) {
      const p = await (await browser.newContext({ locale: 'pt-BR', viewport })).newPage();
      p.setDefaultTimeout(30000);
      await p.route('**/model-store.js', (r) => r.fulfill({ body: MODEL, contentType: 'text/javascript' }));
      p.on('pageerror', (e) => errors.push(e.message));
      p.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
      await p.goto(t.base + url);
      return p;
    },
    async shot(p, n) { if (process.env.SHOT_DIR) await p.screenshot({ path: path.join(process.env.SHOT_DIR, `${n}.png`) }); },
    async save(p, target, n) {
      const [d] = await Promise.all([p.waitForEvent('download'), typeof target === 'string' ? p.click(target) : target.click()]);
      await d.saveAs(path.join(ws, n));
      return d.suggestedFilename();
    },
    until: (p, sel, re, timeout = 60000) => p.waitForFunction(([s, r]) => { const all = [...document.querySelectorAll(s)]; return all.length && all.every((e) => new RegExp(r).test(e.textContent)); }, [sel, re], { timeout }).catch(async () => { throw new Error(`esperava ${re} em ${sel}; a tela mostra: ${(await p.locator('main:not([hidden])').innerText()).slice(0, 300)}`); }),
    fits: (p) => p.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
  };
  t.run = async (body) => {
    try { await body(); } catch (e) { t.check('execução sem exceções', false, e.message); }
    await browser.close();
    await srv.close();
    drive.closeAllConnections();
    drive.close();
    process.exit(failed ? 1 : 0);
  };
  return t;
}
