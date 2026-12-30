// Últimos arquivos: nada de conversão pronta some, e o Drive retoma os cortes com um toque.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setup, FIX, ff, link } from './helpers.mjs';
import { fakeSpeech, toInt16 } from '../video-helpers.js';

const files = {};
const t = await setup('historico', files);
const { check, until } = t;
const FAKE = `self.onmessage = (e) => { const d = e.data;
  if (d.type === 'load') return postMessage({ type: 'ready' });
  const w = 'A graça de Deus basta para você.'.split(' '); const n = d.audio.length / 16000;
  postMessage({ type: 'segments', id: d.id, segments: Array.from({ length: Math.floor(n / 0.4) }, (_, i) => ({ start: i * 0.4, end: i * 0.4 + 0.35, text: w[i % w.length] })) }); };`;
const MODEL = 'export const getModel = async () => {}; export const modelProgress = () => null; export const onModel = () => {};';

await t.run(async () => {
  const ctx = await t.browser.newContext({ locale: 'pt-BR', viewport: { width: 390, height: 844 } });
  const open = async (url = '/') => {
    const p = await ctx.newPage();
    p.setDefaultTimeout(30000);
    p.on('pageerror', (e) => t.errors.push(e.message));
    await p.route('**/model-store.js', (r) => r.fulfill({ contentType: 'text/javascript', body: MODEL }));
    await p.route('**/transcribe-worker.js', (r) => r.fulfill({ body: FAKE, contentType: 'text/javascript', headers: { 'Cross-Origin-Embedder-Policy': 'require-corp' } }));
    await p.goto(t.base + url);
    return p;
  };
  const names = (p) => p.locator('#recent li b').allTextContents();

  // Conversão no servidor (Opus) e página fechada antes de a cópia chegar.
  let p = await open();
  await p.route('**/api/jobs/*/download', (r) => r.abort());
  await p.setInputFiles('#fileInput', path.join(FIX, 'src.wav'));
  await p.click('[data-key=mais]');
  await p.click('[data-key="Formato:opus"]');
  await p.click('#sheetGo');
  await until(p, '.file .status', '^Pronto em');
  await p.close();
  p = await open();
  await p.locator('#recent li').first().waitFor();
  check('conversão do servidor chega aos últimos mesmo fechando antes', (await names(p))[0].endsWith('.opus'), (await names(p)).join());
  await p.reload();
  await p.locator('#recent li').first().waitFor();
  await p.waitForTimeout(800);
  check('sem duplicar', (await names(p)).length === 1);
  check('celular: atalho no topo leva à lista', await p.isVisible('#toRecent') && await t.fits(p));
  await t.shot(p, 'hist-topo');
  await p.click('#toRecent');
  await p.waitForFunction(() => document.querySelector('#recent').getBoundingClientRect().top < innerHeight - 80 && scrollY > 100);

  // Cortes não empurram conversões para fora.
  await p.evaluate(async () => {
    const { remember } = await import('/history.js');
    for (let i = 0; i < 40; i++) await remember(new Blob(['x']), `c${i}.mp4`, { kind: 'corte' });
    for (let i = 0; i < 20; i++) await remember(new Blob(['y']), `a${i}.mp3`);
  });
  const all = await names(p);
  check('15 conversões e 15 cortes', all.filter((n) => n.endsWith('.mp3')).length === 15 && all.filter((n) => n.endsWith('.mp4')).length === 15, `${all.length}`);

  // Vídeo guardado no disco privado: a limpeza de um dia não pode apagar o que está na lista.
  await p.evaluate(async () => {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('saidas', { create: true });
    const { remember } = await import('/history.js');
    for (const [disk, name] of [['1-x', 'disco.mp4'], ['1-sumiu', 'sumiu.mp4'], ['1-sobra', null]]) {
      const h = await dir.getFileHandle(disk, { create: true });
      const w = await h.createWritable(); await w.write('conteudo'); await w.close();
      if (name) await remember(await h.getFile(), name);
    }
    await dir.removeEntry('1-sumiu');
  });
  await p.reload();
  await p.locator('#recent li').first().waitFor();
  await t.save(p, p.locator('#recent li', { hasText: 'disco.mp4' }).locator('a[download]'), 'disco.mp4');
  const lost = await p.locator('#recent li', { hasText: 'sumiu.mp4' });
  check('arquivo que sumiu do disco é avisado, sem botão quebrado', /não está guardado/.test(await lost.innerText()) && await lost.locator('a[download]').count() === 0);
  await p.waitForFunction(async () => { const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('saidas'); const n = []; for await (const k of d.keys()) n.push(k); return n.join() === '1-x'; });
  check('arquivo do disco privado sobrevive à limpeza, e a sobra é apagada', fs.readFileSync(t.file('disco.mp4'), 'utf8') === 'conteudo');

  // Sem espaço: o nome fica registrado, com aviso.
  await p.evaluate(async () => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (v) { if (v.blob) throw new DOMException('cheio', 'QuotaExceededError'); return put.call(this, v); };
    const { remember } = await import('/history.js');
    await remember(new Blob(['grande']), 'enorme.mp3');
    IDBObjectStore.prototype.put = put;
  });
  const first = p.locator('#recent li').first();
  check('sem espaço: registra o nome e explica', /enorme\.mp3[\s\S]*não está guardado/.test(await first.innerText()) && await first.locator('a[download]').count() === 0 && /Não coube/.test(await p.textContent('#alert')), await first.innerText());
  await t.shot(p, 'hist-cheio');
  await p.close();

  // Drive: fechar no meio dos cortes e tocar em Continuar.
  const pcm = toInt16(fakeSpeech(100, 3));
  fs.writeFileSync(t.file('a.raw'), Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
  ff('-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=24:d=100', '-f', 's16le', '-ar', '8000', '-ac', '1', '-i', t.file('a.raw'), '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-c:a', 'libopus', '-shortest', t.file('Culto.webm'));
  files.video = { path: t.file('Culto.webm'), name: 'Culto.webm', type: 'video/webm' };
  p = await open('/#cortar');
  await p.fill('#cutVideoUrl', link('arquivo_video_1'));
  await p.press('#cutVideoUrl', 'Enter');
  await until(p, '#sheetSub', '1:40');
  await p.click('[data-key="Duração:curto"]');
  await p.click('[data-key="Legenda:com"]');
  while (await p.textContent('#cutCount') !== '3') await p.click(Number(await p.textContent('#cutCount')) > 3 ? '[data-key=menos]' : '[data-key=mais]');
  await p.click('#sheetGo');
  await p.waitForFunction(() => JSON.parse(localStorage.getItem('comunicacao-conviva:retomar'))?.cuts.some((c) => Object.values(c.kept || {})[0]), null, { timeout: 90000 });
  await p.close();
  p = await open('/#cortar');
  await p.waitForSelector('#resume:not([hidden])');
  await t.shot(p, 'hist-drive-retomar');
  await p.click('#resume >> text=Continuar');
  await until(p, '#cutWork h2', '3 cortes prontos', 90000);
  await p.waitForTimeout(1500);
  check('Drive: Continuar faz só o que faltou', await p.isHidden('#sheet') && new Set((await names(p)).filter((n) => /corte/.test(n))).size === 3 && (await names(p)).filter((n) => /corte/.test(n)).length === 3, (await names(p)).filter((n) => /corte/.test(n)).join() + ' sheet=' + await p.isVisible('#sheet'));
  await t.shot(p, 'hist-drive-fim');
  check('sem erros na página', !t.errors.length, t.errors.join(' | '));
});
