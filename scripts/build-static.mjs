// Gera a pasta dist/ para hospedar só a interface (ex.: Netlify).
// Uso: API_BASE=https://seu-backend.onrender.com node scripts/build-static.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'dist');
const apiBase = (process.env.API_BASE || '').replace(/\/$/, '');

if (!apiBase.startsWith('https://') && !apiBase.startsWith('http://localhost') && !apiBase.startsWith('http://127.0.0.1')) {
  console.error('Defina API_BASE com o endereço https do backend (ex.: https://conversor-audio.onrender.com).');
  process.exit(1);
}

fs.rmSync(out, { recursive: true, force: true });
fs.cpSync(path.join(root, 'public'), out, { recursive: true });
fs.cpSync(path.join(root, 'shared'), path.join(out, 'shared'), { recursive: true });
fs.writeFileSync(
  path.join(out, 'config.js'),
  `window.APP_CONFIG = { apiBase: ${JSON.stringify(apiBase)} };\n`,
);
console.log(`dist/ pronto. Backend configurado: ${apiBase}`);
