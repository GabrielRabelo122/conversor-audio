// Editor de verdade: player com forma de onda, monitor, linha do tempo, sincronia e geração de takes.
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../../server.js';
import { fakeSpeech, toInt16 } from '../video-helpers.js';

let chromium;
try {
  ({ chromium } = createRequire(import.meta.url)('playwright'));
} catch {
  console.log('Playwright não instalado: pulando testes de interface.');
  process.exit(0);
}
const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'conv-editor-'));
const file = (n) => path.join(ws, n);
const ff = (...a) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...a]);
// Mesa: 70 s de fala. Vídeo: 48 s dessa fala, começando em 9,5 s, com chiado de câmera.
const pcm = toInt16(fakeSpeech(70, 11));
fs.writeFileSync(file('mesa.raw'), Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
ff('-f', 's16le', '-ar', '8000', '-ac', '1', '-i', file('mesa.raw'), '-ar', '44100', file('Mesa de som.wav'));
ff('-f', 'lavfi', '-i', 'testsrc2=s=480x270:r=24:d=48', '-ss', '9.5', '-t', '48', '-i', file('Mesa de som.wav'),
  '-f', 'lavfi', '-i', 'anoisesrc=a=0.02:d=48', '-filter_complex', '[1:a]volume=0.4[a];[a][2:a]amix=inputs=2:duration=first[o]',
  '-map', '0:v', '-map', '[o]', '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '800k', '-g', '48', '-c:a', 'libopus', file('Culto de domingo.webm'));

const srv = createServer({ workspace: file('srv') });
await new Promise((r) => (srv.server.listening ? r() : srv.server.once('listening', r)));
const base = `http://127.0.0.1:${srv.server.address().port}`;
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
let failed = 0;
const check = (name, ok, extra = '') => { if (!ok) failed++; console.log(`${ok ? 'ok ' : 'FALHOU'} ${name} ${extra}`); };
const shot = async (page, name) => { if (process.env.SHOT_DIR) await page.screenshot({ path: path.join(process.env.SHOT_DIR, `${name}.png`) }); };
try {
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 860 } });
  const errors = [];
  ctx.on('page', (p) => { p.on('pageerror', (e) => errors.push(e.message)); p.on('console', (m) => m.type() === 'error' && errors.push(m.text())); });

  // ---- áudio
  const a = await ctx.newPage();
  await a.goto(base);
  await a.setInputFiles('#fileInput', file('Mesa de som.wav'));
  await a.waitForFunction(() => document.querySelector('.clip') && !document.querySelector('.clip.waiting'));
  check('forma de onda aparece', true);
  const clip = await a.locator('.clip').boundingBox();
  await a.mouse.click(clip.x + clip.width / 2, clip.y + 20);
  check('clicar na onda leva ao meio', /^0:3[45] \/ 1:10$/.test(await a.textContent('.clock')), await a.textContent('.clock'));
  await a.click('.play');
  await a.waitForFunction(() => { const x = document.querySelector('audio'); return !x.paused && x.currentTime > 35.3; });
  await a.click('#convert');
  await a.waitForFunction(() => /Concluído/.test(document.querySelector('.file .status').textContent), null, { timeout: 60000 });
  await a.click('.file .actions button');
  const before = await a.evaluate(() => document.querySelector('audio').currentTime);
  await a.click('[data-src="converted"]');
  await a.waitForFunction((t) => { const x = document.querySelector('audio'); return x.src.includes('/jobs/') && !x.paused && x.currentTime > t; }, before);
  const after = await a.evaluate(() => document.querySelector('audio').currentTime);
  check('trocar para o convertido continua tocando do mesmo ponto', after - before < 3, `${before.toFixed(1)} → ${after.toFixed(1)}`);
  await a.click('.play');
  check('pausa', await a.evaluate(() => document.querySelector('audio').paused));
  await a.close();

  // ---- vídeo
  const v = await ctx.newPage();
  await v.goto(`${base}/video.html`);
  await shot(v, 'v1');
  await v.setInputFiles('#videoInput', file('Culto de domingo.webm'));
  await v.waitForFunction(() => document.querySelectorAll('.tl-film canvas').length > 3 && !document.querySelector('#monCut .play').disabled);
  check('monitor carrega e a linha do tempo ganha miniaturas', true);
  await v.waitForFunction(() => { const c = [...document.querySelectorAll('.tl-film canvas')].pop(); return c.getContext('2d').getImageData(20, 20, 1, 1).data[3] === 255; });
  check('todas as miniaturas foram desenhadas', true);
  await v.click('#monCut .play');
  await v.waitForFunction(() => document.querySelector('#monCut video').currentTime > 0.5);
  await v.click('#monCut .play');
  const lane = await v.locator('.tl-film').boundingBox();
  await v.mouse.click(lane.x + lane.width * 0.75, lane.y + 10);
  await v.waitForFunction(() => Math.abs(document.querySelector('#monCut video').currentTime - 36) < 0.6);
  check('clicar na linha do tempo leva o vídeo ao ponto', true);

  await v.setInputFiles('#goodInput', file('Mesa de som.wav'));
  await v.check('input[value="tempo"]');
  await v.fill('#tempoSec', '20');
  await v.click('#analyze');
  await v.waitForFunction(() => /concluída/.test(document.getElementById('progText').textContent), null, { timeout: 60000 });
  check('sincronia encontrada no ponto certo', /começa em 0*0?:?0?9[.,][45]/.test(await v.textContent('#syncText')), (await v.textContent('#syncText')).slice(0, 60));
  const n = await v.locator('.tl-take').count();
  check('takes na linha do tempo e na lista', n >= 2 && n === await v.locator('#takesList li').count(), `${n}`);
  check('confiança alta: já pode gerar, sem passo extra', await v.isEnabled('#generate') && await v.isHidden('#confirmRow'));
  await v.locator('.tl-take').nth(1).click();
  const start = await v.evaluate(() => { const b = document.querySelectorAll('.tl-take')[1]; return parseFloat(b.style.left) / 100 * 48; });
  await v.waitForFunction((s) => { const x = document.querySelector('#monCut video'); return !x.paused && x.currentTime > s && x.currentTime < s + 4; }, start);
  check('clicar no take toca aquele trecho', true);
  await v.fill('.tl-zoom', '4');
  check('zoom alarga a linha do tempo', await v.evaluate(() => document.querySelector('.tl-inner').clientWidth > 3.9 * document.querySelector('.tl-scroll').clientWidth));
  await v.fill('.tl-zoom', '1');
  await v.evaluate(() => { document.querySelector('#monCut video').pause(); document.querySelector('#paneCut .work').scrollTop = 0; });
  await shot(v, 'v2');

  await v.click('#preview');
  await v.waitForFunction(() => /Prévia pronta/.test(document.getElementById('progText').textContent), null, { timeout: 60000 });
  await v.click('#generate');
  await v.waitForFunction((k) => document.querySelectorAll('.tl-take[data-state="done"]').length === k, n, { timeout: 90000 });
  let total = 0;
  for (let i = 0; i < n; i++) {
    const [d] = await Promise.all([v.waitForEvent('download'), v.locator('a.dl').nth(i).click()]);
    await d.saveAs(file(`t${i}.mp4`));
    const s = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type', '-of', 'json', file(`t${i}.mp4`)]).toString();
    const j = JSON.parse(s);
    if (j.streams.length === 2) total += Number(j.format.duration);
    ff('-i', file(`t${i}.mp4`), '-f', 'null', '-'); // decodifica inteiro
  }
  check('takes baixados têm vídeo e som e somam a duração', Math.abs(total - 48) < 0.5, `${total.toFixed(2)}s`);
  if (n > 1) {
    const [z] = await Promise.all([v.waitForEvent('download'), v.click('#zipAll')]);
    await z.saveAs(file('t.zip'));
    check('zip com todos os takes', fs.statSync(file('t.zip')).size > 10000);
  }
  await v.locator('#planCard').scrollIntoViewIfNeeded();
  await shot(v, 'v3');
  await v.click('#tabConv');
  const convert = async (input, format) => {
    await v.setInputFiles('#convInput', input);
    await v.click(`#convFormats button:nth-child(${format})`);
    const t = Date.now();
    await v.click('#convert');
    await v.waitForFunction(() => document.querySelector('#convResult a'), null, { timeout: 60000 });
    const [d] = await Promise.all([v.waitForEvent('download'), v.click('#convResult a')]);
    await d.saveAs(file(d.suggestedFilename()));
    ff('-i', file(d.suggestedFilename()), '-f', 'null', '-');
    return Date.now() - t;
  };
  check('vídeo para WebM não derruba a aba', await convert(file('t0.mp4'), 2) > 0);
  const ms = await convert(file('t0.mp4'), 3);
  check('MP4 para MOV sem recodificar é rápido', ms < 5000, `${ms} ms`);
  await shot(v, 'v4');
  await v.click('#tabCut');
  await v.setViewportSize({ width: 390, height: 844 });
  await v.waitForTimeout(200);
  await v.evaluate(() => scrollTo(0, 0));
  check('celular sem rolagem lateral', await v.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await shot(v, 'v5');
  check('sem erros no console', !errors.length, errors.join(' | '));
} catch (e) {
  check('execução sem exceções', false, e.message);
} finally {
  await browser.close();
  await srv.close();
}
process.exit(failed ? 1 : 0);
