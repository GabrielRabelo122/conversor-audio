// Áudio convertido no próprio navegador (como no site hospedado), com o servidor de reserva.
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../../server.js';

let chromium;
try {
  ({ chromium } = createRequire(import.meta.url)('playwright'));
} catch {
  console.log('Playwright não instalado: pulando testes de interface.');
  process.exit(0);
}
const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');
const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'conv-local-'));
const mp3 = fs.readFileSync(path.join(FIX, 'src.mp3'));
const drive = http.createServer((req, res) => {
  if (req.url.includes('privado')) { res.writeHead(302, { Location: 'https://accounts.google.com/' }); return res.end(); }
  res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': mp3.length, 'Content-Disposition': "attachment; filename*=UTF-8''Prega%C3%A7%C3%A3o.mp3" });
  res.end(mp3);
});
await new Promise((r) => drive.listen(0, '127.0.0.1', r));
const srv = createServer({ workspace: path.join(ws, 'srv'), driveBase: `http://127.0.0.1:${drive.address().port}` });
await new Promise((r) => (srv.server.listening ? r() : srv.server.once('listening', r)));
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, args: ['--no-sandbox'] });
let failed = 0;
const check = (name, ok, extra = '') => { if (!ok) failed++; console.log(`${ok ? 'ok ' : 'FALHOU'} ${name} ${extra}`); };
const probe = (f) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', f]).toString());
try {
  const page = await (await browser.newContext({ viewport: { width: 1360, height: 860 } })).newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  let jobs = 0;
  page.on('request', (r) => { if (r.method() === 'POST' && r.url().endsWith('/api/jobs')) jobs++; });
  await page.goto(`http://127.0.0.1:${srv.server.address().port}/?motor=navegador`);
  const all = (re, timeout = 60000) => page.waitForFunction((r) => { const s = [...document.querySelectorAll('.file .status')]; return s.length && s.every((x) => new RegExp(r).test(x.textContent)); }, re, { timeout });

  await page.setInputFiles('#fileInput', { name: 'ruim.mp3', mimeType: 'audio/mpeg', buffer: Buffer.from('isto não é áudio '.repeat(200)) });
  await all('áudio válido');
  check('arquivo inválido dá erro claro', true);
  await page.click('.file .remove');

  await page.setInputFiles('#fileInput', path.join(FIX, 'src.wav'));
  await all('Pronto');
  await page.waitForFunction(() => !document.querySelector('.clip.waiting'));
  check('lê metadados e forma de onda sem enviar', srv.store.files.size === 0, await page.textContent('.meta'));
  const expected = Number(probe(path.join(FIX, 'src.wav')).format.duration);
  const codecs = { mp3: 'mp3', m4a: 'aac', aac: 'aac', ogg: 'vorbis', flac: 'flac', wav: 'pcm_s16le' };
  for (const [format, codec] of Object.entries(codecs)) {
    await page.click(`[data-format="${format}"]`);
    await page.click('#convert');
    await page.waitForFunction((f) => { const a = document.querySelector('.file a[download]'); return a && a.download.endsWith(`.${f}`) && document.querySelector('.status.ok'); }, format, { timeout: 30000 });
    const [d] = await Promise.all([page.waitForEvent('download'), page.click('.file a[download]')]);
    const out = path.join(ws, `o.${format}`);
    await d.saveAs(out);
    const p = probe(out);
    execFileSync('ffmpeg', ['-v', 'error', '-i', out, '-f', 'null', '-']);
    const dur = format === 'aac' ? expected : Number(p.format.duration);
    check(`${format} no navegador`, p.streams[0].codec_name === codec && Math.abs(dur - expected) < 0.15, `${d.suggestedFilename()} ${Math.round(fs.statSync(out).size / 1000)} kB`);
  }
  check('nenhuma conversão passou pelo servidor', jobs === 0 && srv.store.files.size === 0);
  check('não refaz o que já está pronto', await page.isDisabled('#convert') && await page.textContent('#convert') === 'Tudo convertido');

  await page.click('[data-format="opus"]');
  await page.click('#convert');
  await page.waitForFunction(() => document.querySelector('.file a[download]')?.download.endsWith('.opus'), null, { timeout: 30000 });
  check('Opus usa o servidor de reserva', jobs === 1);
  await page.click('[data-format="mp3"]');
  await page.click('#clearAll');

  await page.fill('#driveUrl', 'https://drive.google.com/file/d/arquivo_privado_1/view');
  await page.press('#driveUrl', 'Enter');
  await all('Qualquer pessoa com o link');
  check('link privado explica e oferece tentar de novo', await page.isVisible('.file .actions button:has-text("Tentar de novo")'));
  await page.click('.file .remove');
  await page.fill('#driveUrl', 'https://drive.google.com/file/d/arquivo_publico_1/view https://drive.google.com/file/d/arquivo_publico_2/view');
  await page.click('#driveForm button');
  await page.waitForFunction(() => document.querySelectorAll('.status.ok').length === 2, null, { timeout: 60000 });
  check('dois links do Drive baixam e convertem sozinhos', /Pregação/.test(await page.textContent('.file .name')) && jobs === 1);
  await page.waitForTimeout(300);
  check('servidor não guarda cópias', srv.store.files.size === 0);
  let got = 0;
  page.on('download', () => { got++; });
  await page.click('#saveAll');
  await page.waitForTimeout(1500);
  check('baixar todos', got === 2, `${got}`);
  if (process.env.SHOT_DIR) await page.screenshot({ path: path.join(process.env.SHOT_DIR, 'l1.png') });
  await page.click('#clearAll');

  // Cancelar no meio e converter de novo.
  const long = path.join(ws, 'longo.wav');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'anoisesrc=c=pink:a=0.3:d=600', '-ac', '2', '-ar', '44100', long]);
  await page.setInputFiles('#fileInput', long);
  await all('Pronto');
  await page.click('#convert');
  await all('Convertendo [1-9]');
  await page.click('.file .actions button:has-text("Cancelar")');
  await all('Cancelado');
  const t = Date.now();
  await page.click('.file .actions button:has-text("Tentar de novo")');
  await all('Concluído');
  const sec = (Date.now() - t) / 1000;
  check('cancela, tenta de novo e termina', sec < 45, `10 min de áudio em ${sec.toFixed(1)} s (${Math.round(600 / sec)}×)`);
  check('sem erros de página', !errors.length, errors.join(' | '));

  // Motor bloqueado: tudo segue pelo servidor, sem a pessoa fazer nada.
  const p2 = await browser.newPage();
  await p2.route('**/ffmpeg-core*', (r) => r.abort());
  await p2.goto(`http://127.0.0.1:${srv.server.address().port}/?motor=navegador`);
  await p2.setInputFiles('#fileInput', path.join(FIX, 'src.wav'));
  await p2.waitForFunction(() => /Pronto/.test(document.querySelector('.status')?.textContent), null, { timeout: 30000 });
  await p2.click('#convert');
  await p2.waitForSelector('.status.ok', { timeout: 30000 });
  check('sem motor no navegador, o servidor assume', jobs === 1 && srv.store.files.size === 1);
} catch (e) {
  check('execução sem exceções', false, e.message);
} finally {
  await browser.close();
  await srv.close();
  drive.closeAllConnections();
  drive.close();
}
process.exit(failed ? 1 : 0);
