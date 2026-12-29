// Conversão no próprio navegador: todos os formatos, vários núcleos, vídeo, cancelar e a reserva do servidor.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setup, FIX, ff, probe } from './helpers.mjs';

const t = await setup('local');
const { check, until } = t;
const pick = async (p, key) => { if (!await p.locator(`[data-key="${key}"]`).count()) await p.click('[data-key=mais]'); await p.click(`[data-key="${key}"]`); };

await t.run(async () => {
  const p = await t.page('/');
  let jobs = 0;
  p.on('request', (r) => { if (r.method() === 'POST' && r.url().endsWith('/api/jobs')) jobs++; });
  const open = () => p.click('.file .btn:has-text("Outro formato")');

  await p.setInputFiles('#fileInput', path.join(FIX, 'src.wav'));
  const expected = Number(probe(path.join(FIX, 'src.wav')).format.duration);
  const codecs = { mp3: 'mp3', m4a: 'aac', aac: 'aac', ogg: 'vorbis', flac: 'flac', wav: 'pcm_s16le' };
  for (const [format, codec] of Object.entries(codecs)) {
    if (format !== 'mp3') await open();
    await pick(p, `Formato:${format}`);
    await p.click('#sheetGo');
    await until(p, '.file .status', `^Pronto em ${format.toUpperCase()}`);
    const name = await t.save(p, '.file a[download]', `o.${format}`);
    const o = probe(t.file(`o.${format}`));
    ff('-i', t.file(`o.${format}`), '-f', 'null', '-');
    const dur = format === 'aac' ? expected : Number(o.format.duration);
    check(`${format} no navegador`, o.streams[0].codec_name === codec && Math.abs(dur - expected) < 0.15 && name.endsWith(`.${format}`), name);
  }
  check('nada passou pelo servidor', jobs === 0 && t.srv.store.files.size === 0);
  await open();
  await pick(p, 'Formato:opus');
  await p.click('#sheetGo');
  await until(p, '.file .status', '^Pronto em OPUS|^Pronto em Opus');
  check('Opus usa o servidor de reserva', jobs === 1);
  await p.click('#clearAll');

  // Dez minutos de áudio: vários núcleos, sem costura, com título e capa.
  ff('-f', 'lavfi', '-i', 'sine=f=440:d=600:r=44100', '-f', 'lavfi', '-i', 'anoisesrc=c=pink:a=0.1:d=600:r=44100', '-filter_complex', '[0][1]amix=inputs=2[o]', '-map', '[o]', '-ac', '2', '-metadata', 'title=Culto', t.file('longo.wav'));
  await p.setInputFiles('#fileInput', t.file('longo.wav'));
  await pick(p, 'Formato:mp3');
  await p.click('#sheetGo');
  await until(p, '.file .status', 'Convertendo para MP3… [1-9]');
  await p.click('.file .btn:has-text("Cancelar")');
  await until(p, '.file .status', 'Cancelado');
  const at = Date.now();
  await p.click('.file .btn:has-text("Tentar de novo")');
  await until(p, '.file .status', '^Pronto');
  const sec = (Date.now() - at) / 1000;
  await t.save(p, '.file a[download]', 'longo.mp3');
  const long = probe(t.file('longo.mp3'));
  check('cancela, tenta de novo e termina rápido', sec < 30, `10 min em ${sec.toFixed(1)} s (${Math.round(600 / sec)}×)`);
  check('duração e título mantidos', Math.abs(Number(long.format.duration) - 600) < 0.1 && long.format.tags?.title === 'Culto', `${long.format.duration} ${JSON.stringify(long.format.tags)}`);
  const noise = execFileSync('ffmpeg', ['-v', 'error', '-i', t.file('longo.mp3'), '-f', 'null', '-'], { stdio: ['ignore', 'pipe', 'pipe'] }).toString();
  check('arquivo emendado decodifica sem avisos', noise === '');
  await p.click('#clearAll');

  // Vídeo na mesma tela.
  ff('-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=25:d=8', '-f', 'lavfi', '-i', 'sine=d=8', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', t.file('Culto.mp4'));
  await p.setInputFiles('#fileInput', t.file('Culto.mp4'));
  check('vídeo ganha opções de vídeo', await p.isVisible('[data-key="Formato:som"]') && await p.locator('[data-key="Formato:wav"]').count() === 0);
  await t.shot(p, 'video-ask');
  for (const [key, label, vcodec, h] of [['mov', 'MOV', 'h264', 360], ['webm', 'WebM', 'vp8|vp9', 360], ['som', 'MP3', null, 0], ['mp4', 'MP4', 'h264', 360]]) {
    if (key !== 'mov') await open();
    await pick(p, `Formato:${key}`);
    const a = Date.now();
    await p.click('#sheetGo');
    await until(p, '.file .status', `^Pronto em ${label}`);
    const ms = Date.now() - a;
    const name = await t.save(p, '.file a[download]', `v-${key}`);
    ff('-i', t.file(`v-${key}`), '-f', 'null', '-');
    const v = probe(t.file(`v-${key}`)).streams.find((s) => s.codec_type === 'video');
    check(`vídeo para ${label}`, vcodec ? new RegExp(vcodec).test(v.codec_name) && v.height === h : !v && name.endsWith('.mp3'), `${name} ${ms} ms`);
  }
  // Comprimir: cada opção menor que a anterior, som e duração mantidos, limite respeitado.
  ff('-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=25:d=12', '-f', 'lavfi', '-i', 'sine=d=12', '-vf', 'noise=alls=12:allf=t', '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '8M', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', t.file('Pesado.mp4'));
  await p.setInputFiles('#fileInput', t.file('Pesado.mp4'));
  const sizes = [fs.statSync(t.file('Pesado.mp4')).size];
  for (const key of ['leve', 'bem', 'limite']) {
    if (key !== 'leve') await open();
    await pick(p, `Tamanho do arquivo:${key}`);
    if (key === 'limite') await p.fill('#videoMB', '1');
    if (key === 'leve') await t.shot(p, 'video-size');
    await p.click('#sheetGo');
    await until(p, '.file:first-child .status', '^Pronto em MP4.*menor');
    const name = await t.save(p, '.file:first-child a[download]', `c-${key}.mp4`);
    const got = probe(t.file(`c-${key}.mp4`));
    const size = fs.statSync(t.file(`c-${key}.mp4`)).size;
    ff('-i', t.file(`c-${key}.mp4`), '-f', 'null', '-');
    check(`comprimir (${key})`, size < sizes.at(-1) && Math.abs(got.format.duration - 12) < 0.3 && got.streams.length === 2 && name.includes('comprimido') && (key !== 'limite' || size <= 1e6), `${sizes[0]} → ${size}, ${got.streams.find((s) => s.height)?.height}p`);
    sizes.push(size);
  }

  // Últimos arquivos: continuam depois de reabrir, no máximo 15, e dá para excluir.
  const recent = p.locator('#recent li');
  const before = await recent.count();
  await p.reload();
  await recent.first().waitFor();
  check('últimos arquivos sobrevivem a fechar a página', before > 3 && await recent.count() === before && (await recent.first().innerText()).includes('Pesado (comprimido)'), `${before}`);
  await t.save(p, recent.first().locator('a[download]'), 'guardado.mp4');
  check('arquivo guardado baixa igual', fs.readFileSync(t.file('guardado.mp4')).equals(fs.readFileSync(t.file('c-limite.mp4'))));
  await t.shot(p, 'recent');
  await recent.first().locator('text=Excluir').click();
  await recent.first().locator('text=Excluir mesmo?').click();
  await p.waitForFunction((n) => document.querySelectorAll('#recent li').length === n, before - 1);
  check('exclui um', true);
  await p.evaluate(async () => { const { remember } = await import('/history.js'); for (let i = 0; i < 18; i++) await remember(new Blob(['x']), `t${i}.mp3`); });
  check('guarda só os 15 mais recentes', await recent.count() === 15 && (await recent.first().innerText()).includes('t17.mp3'));

  await p.setInputFiles('#fileInput', [t.file('Culto.mp4'), path.join(FIX, 'src.wav')]);
  check('vídeo e áudio juntos: opções de áudio', await p.isVisible('[data-key="Formato:wav"]'));
  await p.keyboard.press('Escape');
  check('sem erros na página', !t.errors.length, t.errors.join(' | '));

  // Motor bloqueado: tudo segue pelo servidor, sem a pessoa fazer nada.
  const p2 = await (await t.browser.newContext()).newPage();
  await p2.route('**/ffmpeg-core*', (r) => r.abort());
  await p2.goto(t.base);
  await p2.setInputFiles('#fileInput', path.join(FIX, 'src.wav'));
  await p2.click('#sheetGo');
  await until(p2, '.file .status', '^Pronto');
  check('sem motor no navegador, o servidor assume', t.srv.store.files.size >= 1);
});
