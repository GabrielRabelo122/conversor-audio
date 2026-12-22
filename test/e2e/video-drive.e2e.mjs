// Aba Vídeo com link do Drive, no navegador e com o motor de verdade. Requer Playwright e ffmpeg.
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../../server.js';

let chromium;
try {
  ({ chromium } = createRequire(import.meta.url)('playwright'));
} catch {
  console.log('Playwright não instalado: pulando testes de interface.');
  process.exit(0);
}
const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'conv-video-'));
const clip = path.join(ws, 'clip.mp4');
// Ruído na imagem para passar de 8 MB (mais de uma parte).
execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=25:d=25,noise=alls=60:allf=t', '-f', 'lavfi', '-i', 'sine=d=25',
  '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '5M', '-g', '50', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', clip]);
const video = fs.readFileSync(clip);
const drive = http.createServer((req, res) => {
  if (req.url.includes('privado')) { res.writeHead(302, { Location: 'https://accounts.google.com/' }); return res.end(); }
  res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': video.length, 'Content-Disposition': 'attachment; filename="Culto.mp4"' });
  res.write(video.subarray(0, video.length >> 1));
  setTimeout(() => res.end(video.subarray(video.length >> 1)), 1200);
});
await new Promise((r) => drive.listen(0, '127.0.0.1', r));
const srv = createServer({ workspace: path.join(ws, 'srv'), driveBase: `http://127.0.0.1:${drive.address().port}` });
await new Promise((r) => (srv.server.listening ? r() : srv.server.once('listening', r)));
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, args: ['--no-sandbox'] });
let failed = 0;
const check = (name, ok, extra = '') => { if (!ok) failed++; console.log(`${ok ? 'ok ' : 'FALHOU'} ${name} ${extra}`); };
const link = (id) => `https://drive.google.com/file/d/${id}/view?usp=sharing`;
try {
  console.log(`vídeo de teste: ${(video.length / 1e6).toFixed(1)} MB`);
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`http://127.0.0.1:${srv.server.address().port}/video.html`);
  const text = (id, re, timeout = 30000) => page.waitForFunction(([i, r]) => new RegExp(r).test(document.getElementById(i).textContent), [id, re], { timeout });

  await page.fill('#driveVideo input', link('arquivo_privado_1'));
  await page.press('#driveVideo input', 'Enter');
  await text('alert', 'Qualquer pessoa com o link');
  check('link privado explica como liberar', true);

  await page.fill('#driveVideo input', link('arquivo_publico_1'));
  await page.click('#driveVideo button');
  await text('driveVideo', 'Baixando do Drive… [1-9]');
  check('mostra o progresso e segura o Analisar', await page.isDisabled('#analyze'));
  await page.click('#driveVideo button');
  await text('driveVideo', '^\\s*Baixar\\s');
  check('cancelar volta ao início', (await page.textContent('#videoName')) === 'Escolha o vídeo');

  await page.click('#driveVideo button');
  await text('videoName', 'Culto.mp4');
  await page.check('input[value="tempo"]', { force: true });
  await page.fill('#tempoSec', '20');
  if (process.env.SHOT_DIR) await page.screenshot({ path: path.join(process.env.SHOT_DIR, 'video.png') });
  await page.click('#analyze');
  await text('progText', 'Análise concluída', 120000);
  check('vídeo do Drive é analisado', !(await page.isHidden('#planCard')));

  await page.fill('#driveGood input', link('arquivo_publico_2'));
  await page.click('#driveGood button');
  await text('goodName', 'Culto.mp4');
  check('áudio bom também aceita link', true);

  await page.click('#tabConv');
  await page.click('#convSpeed button:nth-child(2)');
  await page.fill('#driveConv input', link('arquivo_publico_3'));
  await page.click('#driveConv button');
  await page.waitForSelector('#convResult a', { timeout: 180000 });
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#convResult a')]);
  const out = path.join(ws, 'out.mp4');
  await dl.saveAs(out);
  const dur = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', out]).toString());
  check('link na conversão baixa e converte sozinho', Math.abs(dur - 25) < 0.3, `${dur}s`);
  await page.waitForTimeout(300);
  check('servidor não guarda cópias', srv.store.files.size === 0);
  await page.setViewportSize({ width: 375, height: 800 });
  check('celular sem rolagem lateral', await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  if (process.env.SHOT_DIR) await page.screenshot({ path: path.join(process.env.SHOT_DIR, 'video-mobile.png') });
  check('sem erros de página', !errors.length, errors.join(' | '));
} catch (e) {
  check('execução sem exceções', false, e.message);
} finally {
  await browser.close();
  await srv.close();
  drive.closeAllConnections();
  drive.close();
}
process.exit(failed ? 1 : 0);
