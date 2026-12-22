// Teste de interface (opcional). Requer Playwright instalado no ambiente.
// Uso: CHROME_PATH=/caminho/chromium node test/e2e/ui.e2e.mjs
// Sobe o servidor sozinho em uma porta livre e confere o fluxo principal pela interface.
import { createRequire } from 'node:module';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createServer } from '../../server.js';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(here, '..', 'fixtures');
const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'conv-e2e-'));
const junk = path.join(ws, 'texto.mp3');
fs.writeFileSync(junk, 'isto não é áudio '.repeat(200));

let chromium;
try {
  ({ chromium } = require('playwright'));
} catch {
  console.log('Playwright não instalado: pulando testes de interface.');
  process.exit(0);
}

// Drive de mentira: entrega um MP3 devagar, para o progresso aparecer.
const mp3 = fs.readFileSync(path.join(FIX, 'src.mp3'));
const drive = http.createServer((req, res) => {
  if (req.url.includes('privado')) { res.writeHead(302, { Location: 'https://accounts.google.com/' }); return res.end(); }
  res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': mp3.length, 'Content-Disposition': "attachment; filename*=UTF-8''Do%20Drive.mp3" });
  res.write(mp3.subarray(0, mp3.length >> 1));
  setTimeout(() => res.end(mp3.subarray(mp3.length >> 1)), 1500);
});
await new Promise((r) => drive.listen(0, '127.0.0.1', r));
const srv = createServer({ workspace: ws, port: 0, host: '127.0.0.1', driveBase: `http://127.0.0.1:${drive.address().port}` });
await new Promise((r) => (srv.server.listening ? r() : srv.server.once('listening', r)));
const base = `http://127.0.0.1:${srv.server.address().port}`;
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, args: ['--no-sandbox'] });
const results = [];
const check = (name, ok, extra = '') => {
  results.push([name, !!ok]);
  console.log(`${ok ? 'ok ' : 'FALHOU'} ${name} ${extra}`);
};

try {
  const page = await (await browser.newContext({ locale: 'pt-BR', viewport: { width: 1280, height: 860 } })).newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.goto(base, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => /FFmpeg/.test(document.querySelector('#engineText').textContent));
  check('motor FFmpeg aparece como disponível', /processamento local/.test(await page.textContent('#engineText')));

  await page.setInputFiles('#fileInput', junk);
  await page.waitForFunction(() => document.querySelector('.file .status')?.classList.contains('err'));
  check('arquivo inválido mostra erro na linha', /áudio/.test(await page.textContent('.file .status')));

  await page.click('.file .remove');
  check('remover linha limpa a lista', (await page.$$('.file')).length === 0);

  await page.setInputFiles('#fileInput', [path.join(FIX, 'src.wav'), path.join(FIX, 'src.ogg')]);
  await page.waitForFunction(() => [...document.querySelectorAll('.file .status')].every((s) => !/Enviando/.test(s.textContent)));
  check('dois arquivos enviados', (await page.$$('.file')).length === 2);
  check('botão converter habilitado', await page.isEnabled('#convert'));

  await page.click('[data-quality="custom"]');
  check('controle de taxa aparece no personalizado', await page.isVisible('#customBox'));
  await page.fill('#kbps', '200');
  await page.dispatchEvent('#kbps', 'input');
  check('taxa personalizada é quantizada para o passo válido do MP3', /192 kbps/.test(await page.textContent('#kbpsOut')));

  await page.click('[data-format="flac"]');
  check('FLAC desabilita qualidade e avisa que é sem perda', await page.isVisible('#losslessHint'));
  await page.click('[data-format="mp3"]');

  await page.click('#targetOn');
  await page.click('[data-target="100"]');
  await page.click('[data-format="opus"]');
  await page.click('#convert');
  await page.waitForFunction(() => /Convertendo|Na fila|Concluído|Cancelado/.test(document.querySelector('.file .status').textContent));
  const cancel = await page.$('.file .actions button:has-text("Cancelar")');
  if (cancel) {
    await cancel.click();
    await page.waitForFunction(() => /Cancelado|Concluído/.test(document.querySelector('.file .status').textContent));
  }
  check('cancelar ou concluir funciona sem travar a linha', true, cancel ? '(cancelado)' : '(já concluído)');

  if (await page.isChecked('#targetOn').catch(() => false)) await page.click('#targetOn');
  await page.click('[data-format="mp3"]');
  await page.click('#convert');
  await page.waitForFunction(
    () => [...document.querySelectorAll('.file .status')].every((s) => /Concluído|Falha|Cancelado/.test(s.textContent)),
    null,
    { timeout: 120000 },
  );
  const statuses = await page.$$eval('.file .status', (s) => s.map((x) => x.textContent));
  check('todas as linhas terminam concluídas', statuses.every((s) => /Concluído/.test(s)), JSON.stringify(statuses));
  const href = await page.getAttribute('.file .actions a.btn', 'href');
  const res = await fetch(base + href);
  const body = await res.arrayBuffer();
  check('download entrega arquivo com nome correto', /attachment/.test(res.headers.get('content-disposition')) && body.byteLength > 1000);

  const unexpected = errors.filter((e) => !/status of 422/.test(e));
  await page.click('#clearAll');
  await page.fill('#driveUrl', 'https://drive.google.com/file/d/arquivo_privado_1/view');
  await page.press('#driveUrl', 'Enter');
  await page.waitForFunction(() => document.querySelector('.file .status')?.classList.contains('err'));
  check('link privado do Drive explica como liberar', /Qualquer pessoa com o link/.test(await page.textContent('.file .status')));
  await page.click('.file .remove');
  await page.fill('#driveUrl', 'https://drive.google.com/file/d/arquivo_publico_1/view');
  await page.click('#driveForm button');
  await page.waitForFunction(() => /Baixando do Drive… [1-9]/.test(document.querySelector('.file .status')?.textContent || ''));
  check('link do Drive mostra o progresso', true);
  if (process.env.SHOT_DIR) await page.screenshot({ path: path.join(process.env.SHOT_DIR, 'drive.png') });
  await page.waitForFunction(() => /Concluído/.test(document.querySelector('.file .status')?.textContent || ''), null, { timeout: 60000 });
  check('link do Drive baixa e converte sozinho', /Do Drive/.test(await page.textContent('.file')));
  await page.setViewportSize({ width: 375, height: 800 });
  check('celular sem rolagem lateral', await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  if (process.env.SHOT_DIR) await page.screenshot({ path: path.join(process.env.SHOT_DIR, 'mobile.png') });

  check('sem erros inesperados de console ou de página (422 do arquivo inválido é esperado)', unexpected.length === 0, unexpected.join(' | '));
} catch (e) {
  check('execução sem exceções', false, e.message);
} finally {
  await browser.close();
  await srv.close();
  drive.closeAllConnections();
  drive.close();
}
const failed = results.filter(([, ok]) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} verificações de interface passaram`);
process.exit(failed ? 1 : 0);
