// Aba Converter: pop-up, opções, player, Drive e celular. Também com o servidor fazendo a conversão (?motor=servidor).
import fs from 'node:fs';
import path from 'node:path';
import { setup, FIX, link, probe } from './helpers.mjs';

const t = await setup('ui', { publico: { path: path.join(FIX, 'src.mp3'), name: 'Pregação.mp3', type: 'audio/mpeg', slow: 1500 } });
const { check, until } = t;
fs.writeFileSync(t.file('ruim.mp3'), 'isto não é áudio '.repeat(200));

await t.run(async () => {
  for (const mode of ['navegador', 'servidor']) {
    const p = await t.page(`/?motor=${mode}`);
    const tag = (s) => `[${mode}] ${s}`;
    check(tag('nome e logo'), await p.title() === 'Comunicação Conviva' && await p.evaluate(() => document.querySelector('.brand img').naturalWidth > 0));
    check(tag('nenhuma opção antes do arquivo'), await p.isHidden('#sheet') && await p.isHidden('#listBox'));
    await t.shot(p, `ui-${mode}-0`);

    await p.setInputFiles('#fileInput', t.file('ruim.mp3'));
    await until(p, '#sheetSub', 'áudio');
    check(tag('arquivo inválido explica no pop-up e não deixa converter'), await p.isDisabled('#sheetGo'));
    await p.keyboard.press('Escape');
    check(tag('e na lista'), await p.locator('.status.err').count() === 1);
    await p.click('.file .remove');
    check(tag('remover limpa a lista'), await p.isHidden('#listBox'));

    await p.setInputFiles('#fileInput', path.join(FIX, 'src.wav'));
    check(tag('o pop-up abre sozinho e pergunta o formato'), /Converter para qual formato/.test(await p.textContent('#sheet')));
    await p.waitForFunction(() => /MB/.test(document.querySelector('[data-key="Qualidade:balanced"] small')?.textContent || ''));
    check(tag('mostra o tamanho de cada qualidade'), true, await p.textContent('[data-key="Qualidade:balanced"] small'));
    check(tag('não oferece baixar antes de converter'), await p.locator('text=/^Baixar/ >> visible=true').count() === 0);
    await t.shot(p, `ui-${mode}-1`);
    await p.click('.x[aria-label=Fechar]');
    check(tag('fechar guarda o arquivo com o botão Converter'), await p.isVisible('.file .btn:has-text("Converter")'));

    await p.click('.file .btn:has-text("Converter")');
    await p.click('[data-key=mais]');
    await p.click('[data-key="Formato:flac"]');
    check(tag('FLAC esconde a qualidade'), await p.locator('[data-key^="Qualidade:"]').count() === 0);
    await p.click('[data-key="Formato:mp3"]');
    await p.click('[data-key=opcoes]');
    await p.fill('#kbps', '200');
    await p.dispatchEvent('#kbps', 'change');
    check(tag('taxa exata vai para o passo válido'), /192 kbps/.test(await p.textContent('[data-key="Qualidade:custom"]')));
    await p.click('[data-key=limite]');
    await p.fill('#targetMB', '1');
    await p.click('#sheetGo');
    await until(p, '.file .status', '^Pronto em MP3');
    const name = await t.save(p, '.file a[download]', `${mode}.mp3`);
    const o = probe(t.file(`${mode}.mp3`));
    check(tag('limite de tamanho respeitado, nome certo'), o.streams[0].codec_name === 'mp3' && Number(o.format.size) <= 1e6 && /src.*\.mp3$/.test(name), `${name} ${o.format.size}`);
    check(tag('botão diz o formato'), await p.textContent('.file a[download]') === 'Baixar MP3');

    await p.waitForFunction(() => !document.querySelector('.clip.waiting'));
    const clip = await p.locator('.clip').boundingBox();
    await p.mouse.click(clip.x + clip.width / 2, clip.y + 20);
    await p.click('.play');
    await p.waitForFunction(() => { const a = document.querySelector('audio'); return !a.paused && a.currentTime > 0.2; });
    const before = await p.evaluate(() => document.querySelector('audio').currentTime);
    await p.click('[data-src=converted]');
    await p.waitForFunction((b) => { const a = document.querySelector('audio'); return !a.paused && a.currentTime > b; }, before);
    check(tag('player: vai ao ponto, toca e troca para o convertido sem perder o lugar'), true, `${before.toFixed(1)} s`);
    await p.click('.play');

    await p.click('.file .btn:has-text("Outro formato")');
    check(tag('lembra o último formato'), await p.getAttribute('[data-key="Formato:mp3"]', 'aria-pressed') === 'true');
    await p.click('[data-key=limite]');
    await p.click('[data-key="Formato:wav"]');
    await p.click('#sheetGo');
    await until(p, '.file .status', '^Pronto em WAV');
    check(tag('outro formato'), await p.textContent('.file a[download]') === 'Baixar WAV');
    await p.click('#clearAll');

    await p.fill('#driveUrl', link('arquivo_privado_1'));
    await p.press('#driveUrl', 'Enter');
    await until(p, '#sheetSub', 'Qualquer pessoa com o link');
    await p.keyboard.press('Escape');
    check(tag('link privado explica e oferece tentar de novo'), await p.isVisible('.file .btn:has-text("Tentar de novo")'));
    await p.click('#clearAll');

    await p.fill('#driveUrl', link('arquivo_publico_1'));
    await p.click('#driveForm button');
    await p.click('[data-key="Formato:m4a"]'); // escolhe enquanto ainda está chegando
    await p.click('#sheetGo');
    check(tag('dá para escolher antes de o arquivo chegar'), /Chegando|Abrindo|Lendo|Enviando/.test(await p.textContent('.file .status')), await p.textContent('.file .status'));
    await until(p, '.file .status', '^Pronto em M4A');
    check(tag('e converte sozinho quando chega'), /Pregação/.test(await p.textContent('.file .name')));

    await p.setInputFiles('#fileInput', [path.join(FIX, 'src.ogg'), path.join(FIX, 'src.flac')]);
    check(tag('vários arquivos, um pop-up só'), await p.textContent('#sheetTitle') === '2 arquivos');
    await p.click('[data-key="Formato:mp3"]');
    await p.click('#sheetGo');
    await until(p, '.file .status', '^Pronto em (MP3|M4A)');
    let got = 0;
    p.on('download', () => { got++; });
    await p.click('#saveAll');
    await p.waitForTimeout(1800);
    check(tag('baixar todos'), got === 3, `${got}`);
    await t.shot(p, `ui-${mode}-2`);
    await p.context().close();
  }

  const m = await t.page('/', { width: 375, height: 760 });
  await t.shot(m, 'cel-0');
  check('celular: sem rolagem lateral', await t.fits(m));
  await m.setInputFiles('#fileInput', path.join(FIX, 'src.wav'));
  await m.waitForTimeout(600);
  const box = await m.locator('#sheet').boundingBox();
  check('celular: pop-up sobe de baixo, com o botão à vista', Math.abs(box.y + box.height - 760) < 2 && await m.evaluate(() => document.querySelector('#sheetGo').getBoundingClientRect().bottom <= 760));
  await t.shot(m, 'cel-1');
  await m.click('#sheetGo');
  await until(m, '.file .status', '^Pronto');
  check('celular: lista sem rolagem lateral', await t.fits(m));
  await t.shot(m, 'cel-2');

  const old = await t.page('/video.html');
  await old.waitForURL('**/#cortar');
  check('endereço antigo da aba de vídeo continua valendo', await old.isVisible('#cutForm'));
  const bad = t.errors.filter((e) => !/status of 4\d\d/.test(e));
  check('sem erros na página', !bad.length, bad.join(' | '));
});
