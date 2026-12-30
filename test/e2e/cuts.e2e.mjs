// Aba Cortar: vídeo + mesa, cortes, legenda (reconhecimento de fala simulado), correção, vídeo inteiro e Drive.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setup, ff, probe, link } from './helpers.mjs';
import { fakeSpeech, toInt16 } from '../video-helpers.js';

const mode = process.argv.includes('compat') ? '?compat' : ''; // sem os codecs do computador
const files = {};
const t = await setup('cortes', files);
const { check, until } = t;
// Mesa: 130 s de fala. Vídeo: 100 s dela, a partir de 9,5 s, com chiado de câmera e um tom de 3 kHz que só existe na câmera.
// Montar demora mais que testar: fica guardado e as duas partes usam o mesmo.
const stock = path.join(os.tmpdir(), 'conviva-fixtures-1');
if (!fs.existsSync(path.join(stock, 'Culto.webm'))) {
const pcm = toInt16(fakeSpeech(130, 11));
fs.writeFileSync(t.file('mesa.raw'), Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
ff('-f', 's16le', '-ar', '8000', '-ac', '1', '-i', t.file('mesa.raw'), '-ar', '44100', t.file('Mesa.wav'));
ff('-f', 'lavfi', '-i', 'color=c=0x204060:s=960x540:r=24:d=100,drawbox=x=640:y=0:w=320:h=540:c=0x20a040:t=fill', '-ss', '9.5', '-t', '100', '-i', t.file('Mesa.wav'),
  '-f', 'lavfi', '-i', 'anoisesrc=a=0.02:d=100', '-f', 'lavfi', '-i', 'sine=f=3000:d=100', '-filter_complex', '[1:a]volume=0.4[a];[3:a]volume=0.3[s];[a][2:a][s]amix=inputs=3:duration=first:normalize=0[o]',
  '-map', '0:v', '-map', '[o]', '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '800k', '-g', '48', '-c:a', 'libopus', t.file('Culto.webm'));
fs.mkdirSync(stock, { recursive: true });
for (const n of ['Mesa.wav', 'Culto.webm']) { fs.copyFileSync(t.file(n), path.join(stock, `${process.pid}-${n}`)); fs.renameSync(path.join(stock, `${process.pid}-${n}`), path.join(stock, n)); }
} else for (const n of ['Mesa.wav', 'Culto.webm']) fs.copyFileSync(path.join(stock, n), t.file(n));
files.video = { path: t.file('Culto.webm'), name: 'Culto.webm', type: 'video/webm', slow: 1200 };
files.mesa = { path: t.file('Mesa.wav'), name: 'Mesa.wav', type: 'audio/wav', slow: 600 };

const FAKE = `self.onmessage = (e) => { const d = e.data;
  if (d.type === 'load') return postMessage({ type: 'ready' });
  const w = 'A graça de Deus basta para você. Nunca é tarde para voltar para casa.'.split(' '); const n = d.audio.length / 16000;
  postMessage({ type: 'segments', id: d.id, segments: Array.from({ length: Math.floor(n / 0.4) }, (_, i) => ({ start: i * 0.4, end: i * 0.4 + 0.35, text: w[i % w.length] })) }); };`;

/** Cor média de um pedaço de um quadro do vídeo: [r, g, b]. */
const color = (f, at, crop) => [...execFileSync('ffmpeg', ['-v', 'error', '-ss', String(at), '-i', f, '-frames:v', '1', '-vf', `crop=${crop},scale=1:1:flags=area,format=rgb24`, '-f', 'rawvideo', '-'])];
/** Pontos claros (branco das letras e do logo) numa faixa do quadro. */
const whites = (f, at, crop) => execFileSync('ffmpeg', ['-v', 'error', '-ss', String(at), '-i', f, '-frames:v', '1', '-vf', `crop=${crop},format=gray`, '-f', 'rawvideo', '-'], { maxBuffer: 1 << 26 }).reduce((s, v) => s + (v > 235), 0);
const tone = (f) => { const e = execFileSync('sh', ['-c', `ffmpeg -hide_banner -i "$1" -af "bandpass=f=3000:w=40,volumedetect" -f null - 2>&1`, 'sh', f]).toString(); return Number(/mean_volume: (-?[\d.]+)/.exec(e)[1]); };

const isDesk = (n) => Math.abs(tone(t.file(n)) - tone(t.file('Mesa.wav'))) < 4 && tone(t.file(n)) < tone(t.file('Culto.webm')) - 8;
const tones = (n) => `${tone(t.file(n))} dB; mesa ${tone(t.file('Mesa.wav'))}, câmera ${tone(t.file('Culto.webm'))}`;

async function computer() {
  const p = await t.page(`/${mode}#cortar`);
  await p.route('**/transcribe-worker.js', (r) => r.fulfill({ body: FAKE, contentType: 'text/javascript', headers: { 'Cross-Origin-Embedder-Policy': 'require-corp' } }));
  await t.shot(p, 'cortes-0');
  await p.setInputFiles('#cutInput', t.file('Mesa.wav'));
  check('só o áudio: avisa que falta o vídeo', /Falta o vídeo/.test(await p.textContent('#alert')) && await p.isHidden('#sheet'));

  await p.setInputFiles('#cutInput', [t.file('Mesa.wav'), t.file('Culto.webm')]);
  await until(p, '#sheetSub', '1:40');
  check('reconhece qual é o vídeo e qual é a mesa', await p.textContent('#sheetTitle') === 'Culto.webm' && /Mesa\.wav/.test(await p.textContent('.som')));
  check('pergunta cortes ou vídeo inteiro', await p.isVisible('[data-key="Objetivo:inteiro"]'));
  await p.click('[data-key="Objetivo:inteiro"]');
  check('vídeo inteiro esconde as opções de corte', await p.locator('#cutCount').count() === 0);
  await p.click('[data-key="Objetivo:cortes"]');
  await p.click('[data-key="Destino:instagram"]');
  await p.click('[data-key="Duração:curto"]');
  await p.click('[data-key="Legenda:duas"]');
  for (let i = 0; i < 3; i++) await p.click('[data-key=menos]');
  check('quantidade de cortes', await p.textContent('#cutCount') === '2' && /Gerar 2 cortes/.test(await p.textContent('#sheetGo')));
  // Logo: botões de posição, tamanho e arrastar na prévia.
  const spot = () => p.evaluate(() => { const i = document.querySelector('#preview img').getBoundingClientRect(); const s = document.querySelector('#preview').getBoundingClientRect(); return { x: (i.left - s.left) / s.width, y: (i.top - s.top) / s.height, w: i.width / s.width }; });
  const start = await spot();
  await p.click('[data-key="posicao:0,1"]');
  const low = await spot();
  await p.click('[data-key="logoSize:g"], [data-key="Tamanho do logo:g"]');
  const big = await spot();
  check('logo muda de lugar e de tamanho', low.x < 0.1 && low.y > 0.6 && big.w > low.w * 1.3, JSON.stringify([start, low, big]));
  const box = await p.locator('#preview img').boundingBox();
  const screen = await p.locator('#preview').boundingBox();
  await p.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await p.mouse.down();
  await p.mouse.move(screen.x + screen.width + 50, screen.y - 50, { steps: 5 });
  await p.mouse.up();
  const dragged = await spot();
  check('arrastar leva o logo, sem sair da área', Math.abs(dragged.x + dragged.w - 0.945) < 0.01 && Math.abs(dragged.y - 0.135) < 0.01, JSON.stringify(dragged));
  await p.click('[data-key="posicao:0,1"]');
  await t.shot(p, 'logo');
  await p.click('[data-key="posicao:1,0"]');
  await p.click('[data-key="Tamanho do logo:m"]');
  const look = () => p.evaluate(() => JSON.parse(document.querySelector('.cap').dataset.look));
  /** Há pontos desta cor na amostra? */
  const painted = (rgb) => p.waitForFunction(([r, g, b]) => { const c = document.querySelector('.cap'); if (!c?.dataset.drawn) return false; const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 250 && Math.abs(d[i] - r) + Math.abs(d[i + 1] - g) + Math.abs(d[i + 2] - b) < 12) n++; return n > 60; }, rgb, { timeout: 5000 }).then(() => true, () => false);
  await p.click('[data-key="estilo:caixa"]');
  check('estilo pronto muda a amostra', (await look()).mark === 'caixa' && await painted([95, 122, 52]));
  await t.shot(p, 'cortes-estilos');
  await p.click('[data-key=ajustar]');
  await p.click('[data-key="letra:anton"]');
  await p.click('[data-key="Destaque:chave"]');
  await p.click('[data-key="accent:#6fd3ff"]');
  await p.fill('[data-key="color:livre"]', '#ff00aa');
  check('amostra acompanha as cores, inclusive uma livre', await painted([255, 0, 170]) && await painted([111, 211, 255]));
  check('ajustes continuam abertos', await p.isVisible('[data-key=faixa]'));
  await t.shot(p, 'cortes-cores');
  await p.click('[data-key="estilo:conviva"]');
  await p.fill('#frame', '100'); // tudo à direita: só a parte verde
  await p.waitForTimeout(500);
  await t.shot(p, 'cortes-1');
  await p.click('#sheetGo');
  await until(p, '#cutWork h2', '2 cortes prontos', mode ? 110000 : 45000);
  await t.shot(p, 'cortes-2');
  check('dois cortes, cada um com e sem legenda', await p.locator('.cut a[download]').count() === 4);
  const a = p.locator('.cut').first().locator('a[download]');
  const name = await t.save(p, a.nth(0), 'com.mp4');
  await t.save(p, a.nth(1), 'sem.mp4');
  const o = probe(t.file('com.mp4'));
  const v = o.streams.find((s) => s.codec_type === 'video');
  const len = Number(o.format.duration);
  check('em pé, 1080 × 1920, com som, no tamanho pedido', v.width === 1080 && v.height === 1920 && o.streams.length === 2 && len >= 12 && len <= 33.5, `${name} ${len}s`);
  const [r, g, b] = color(t.file('com.mp4'), 2, '400:200:300:900');
  check('enquadramento escolhido foi respeitado', g > 130 && r < 70 && b < 100, `${r},${g},${b}`);
  const capCom = whites(t.file('com.mp4'), 2, '1080:260:0:1200'); const capSem = whites(t.file('sem.mp4'), 2, '1080:260:0:1200');
  check('legenda só na versão com legenda', capCom > 4000 && capSem === 0, `${capCom} / ${capSem}`);
  check('embaixo, na faixa coberta pelo Instagram, não há legenda', whites(t.file('com.mp4'), 2, '1080:460:0:1460') === 0);
  check('logo abaixo da faixa do topo e fora da borda', whites(t.file('com.mp4'), 2, '1080:250:0:0') === 0 && whites(t.file('com.mp4'), 2, '330:150:720:250') > 3000 && whites(t.file('com.mp4'), 2, '40:400:1040:200') === 0);
  check('o som é o da mesa, não o da câmera', isDesk('com.mp4'), tones('com.mp4'));
  await t.save(p, '#saveCuts', 'cortes.zip');
  check('baixar todos em zip', fs.statSync(t.file('cortes.zip')).size > 3e5);

  await p.locator('.cut').first().locator('text=Corrigir legenda').click();
  await p.fill('[data-key=l0]', 'Texto *corrigido* aqui');
  await t.shot(p, 'cortes-3');
  await p.click('#sheetGo');
  await until(p, '#cutWork h2', '2 cortes prontos');
  await t.save(p, p.locator('.cut').first().locator('a[download]').first(), 'corrigido.mp4');
  check('legenda corrigida gera outro vídeo', !fs.readFileSync(t.file('corrigido.mp4')).equals(fs.readFileSync(t.file('com.mp4'))));
  const before = await p.locator('.cut small').first().textContent();
  await p.locator('.cut').first().locator('text=Outro trecho').click();
  await until(p, '#cutWork h2', '2 cortes prontos');
  check('outro trecho muda o corte', await p.locator('.cut small').first().textContent() !== before, before);

  // YouTube, sem legenda e sem logo; cancelar e refazer.
  await p.click('text=Mudar opções');
  await p.click('[data-key="Destino:youtube"]');
  await p.click('[data-key="Legenda:sem"]');
  await p.click('[data-key=logo]');
  await p.click('#sheetGo');
  await until(p, '#cutWork h2', 'Fazendo');
  await p.click('text=Cancelar');
  await until(p, '#cutWork h2', 'Cancelado|pronto');
  await p.click('text=Mudar opções');
  await p.click('#sheetGo');
  await until(p, '#cutWork h2', '2 cortes prontos');
  await t.save(p, p.locator('.cut a[download]').first(), 'yt.mp4');
  const y = probe(t.file('yt.mp4')).streams.find((s) => s.codec_type === 'video');
  check('YouTube deitado, sem logo nem legenda, depois de cancelar', y.width === 1280 && y.height === 720 && whites(t.file('yt.mp4'), 2, '1280:720:0:0') === 0, `${y.width}x${y.height}`);
  await t.shot(p, 'cortes-4');
  await p.click('text=Outro vídeo');

  // Só o vídeo, com logo e legenda: outro caminho no motor (já travou aqui).
  await p.setInputFiles('#cutInput', t.file('Culto.webm'));
  await until(p, '#sheetSub', '1:40');
  await p.click('[data-key="Destino:instagram"]');
  await p.click('[data-key="Legenda:com"]');
  await p.click('[data-key=logo]');
  await p.click('[data-key=menos]');
  await p.click('#sheetGo');
  await until(p, '#cutWork h2', '1 corte pronto', 50000);
  check('só o vídeo, sem mesa, com logo e legenda', await p.locator('.cut a[download]').count() === 1 && await p.locator('.cut').locator('text=/sem legenda/').count() === 0);
  await p.click('text=Outro vídeo');
  check('sem erros na página', !t.errors.length, t.errors.join(' | '));
}

/** Fecha a página no meio dos cortes e continua depois: só o que faltou é feito. */
async function resume() {
  const ctx = await t.browser.newContext({ locale: 'pt-BR', viewport: { width: 1280, height: 860 } });
  const open = async () => {
    const p = await ctx.newPage();
    p.on('pageerror', (e) => t.errors.push(e.message));
    await p.route('**/model-store.js', (r) => r.fulfill({ contentType: 'text/javascript', body: 'export const getModel = async () => {}; export const modelProgress = () => null; export const onModel = () => {};' }));
    await p.route('**/transcribe-worker.js', (r) => r.fulfill({ body: FAKE, contentType: 'text/javascript', headers: { 'Cross-Origin-Embedder-Policy': 'require-corp' } }));
    await p.goto(`${t.base}/${mode}#cortar`);
    return p;
  };
  const saved = (p) => p.evaluate(() => JSON.parse(localStorage.getItem('comunicacao-conviva:retomar')));
  const both = [t.file('Mesa.wav'), t.file('Culto.webm')];
  let p = await open();
  await p.setInputFiles('#cutInput', both);
  await until(p, '#sheetSub', '1:40');
  await p.click('[data-key="Duração:curto"]');
  await p.click('[data-key="Legenda:com"]');
  while (await p.textContent('#cutCount') !== '3') await p.click(Number(await p.textContent('#cutCount')) > 3 ? '[data-key=menos]' : '[data-key=mais]');
  await p.click('#sheetGo');
  await p.waitForFunction(() => JSON.parse(localStorage.getItem('comunicacao-conviva:retomar'))?.cuts.some((c) => c.kept && Object.values(c.kept)[0]), null, { timeout: 90000 });
  const before = await saved(p);
  await p.close({ runBeforeUnload: false });

  p = await open();
  await p.waitForSelector('#resume:not([hidden])');
  const done = before.cuts.filter((c) => c.kept && Object.values(c.kept)[0]).length;
  check('ao voltar, avisa que parou no meio', new RegExp(`de 3 cortes`).test(await p.textContent('#resume')) && done >= 1 && done < 3, await p.textContent('#resume h2'));
  await t.shot(p, 'retomar');
  await p.setInputFiles('#cutInput', t.file('Culto.webm'));
  check('sem o áudio da mesa, pede os dois', /junto com o áudio/.test(await p.textContent('#alert')) && !!await saved(p));
  await p.setInputFiles('#cutInput', both);
  await until(p, '#cutWork h2', '3 cortes prontos', 90000);
  // O arquivo é gravado logo depois de o cartão ficar pronto.
  await p.waitForFunction(() => !localStorage.getItem('comunicacao-conviva:retomar') && document.querySelectorAll('#recent li').length >= 3);
  const ids = await p.evaluate(() => [...document.querySelectorAll('#recent li')].map((li) => li.dataset.id));
  check('continua sem perguntar e não refaz o que estava pronto', await p.isHidden('#sheet') && ids.length === 3 && before.cuts.flatMap((c) => Object.values(c.kept || {})).every((id) => ids.includes(id)), `${done} já prontos, ${ids.length} guardados`);
  check('terminou: nada para retomar', await saved(p) === null);
  await ctx.close();
}

/** Celular, com links do Drive e vídeo inteiro. */
async function phone() {
  const m = await t.page(`/${mode}#cortar`, { width: 390, height: 844 });
  await t.shot(m, 'cel-cortes-0');
  await m.fill('#cutVideoUrl', link('arquivo_privado_1'));
  await m.press('#cutVideoUrl', 'Enter');
  await until(m, '#sheetSub', 'Qualquer pessoa com o link');
  check('link privado explica e trava o botão', await m.isDisabled('#sheetGo'));
  await m.keyboard.press('Escape');
  await m.click('text=Outro vídeo');
  await m.fill('#cutVideoUrl', link('arquivo_video_1'));
  await m.fill('#cutAudioUrl', link('arquivo_mesa_1'));
  await m.click('#cutForm button');
  await m.waitForTimeout(500);
  check('celular sem rolagem lateral', await t.fits(m) && await m.evaluate(() => { const d = document.querySelector('#sheet'); return d.scrollWidth <= d.clientWidth; }));
  await t.shot(m, 'cel-cortes-1');
  await m.locator('#preview').scrollIntoViewIfNeeded();
  await t.shot(m, 'cel-cortes-2');
  await m.click('[data-key="Objetivo:inteiro"]');
  await m.click('#sheetGo'); // ainda chegando: espera e segue sozinho
  await until(m, '#cutWork h2', 'Pronto, com o som da mesa', 45000);
  await t.save(m, 'text=Baixar vídeo', 'inteiro.mp4');
  const w = probe(t.file('inteiro.mp4'));
  check('dois links: vídeo inteiro com o som da mesa', Math.abs(Number(w.format.duration) - 100) < 0.5 && isDesk('inteiro.mp4'), `${w.format.duration} s, ${tones('inteiro.mp4')}`);
  await m.waitForTimeout(300);
  check('servidor não guarda cópias', t.srv.store.files.size === 0);
  check('celular: sem erros na página', !t.errors.filter((e) => !/status of 4\d\d/.test(e)).length, t.errors.join(' | '));
}

// Uma parte só: node test/e2e/cuts.e2e.mjs computador (ou celular). Com "compat", testa o caminho sem os codecs do computador.
const only = process.argv[2];
await t.run(async () => {
  if (only !== 'celular') { await computer(); await resume(); }
  if (only !== 'computador') await phone();
});
