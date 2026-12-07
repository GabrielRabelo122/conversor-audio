import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeZip } from '../public/video/zip.js';

test('zip gerado é aberto pelo unzip e preserva o conteúdo', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zip-'));
  const a = new Uint8Array(100000).map((_, i) => (i * 7) & 255);
  const b = new TextEncoder().encode('olá mundo');
  fs.writeFileSync(path.join(dir, 't.zip'), makeZip([{ name: 'take 01.mp4', data: a }, { name: 'ação.txt', data: b }]));
  execFileSync('unzip', ['-tqq', path.join(dir, 't.zip')]);
  execFileSync('unzip', ['-qq', '-o', path.join(dir, 't.zip'), '-d', path.join(dir, 'o')]);
  assert.deepEqual(new Uint8Array(fs.readFileSync(path.join(dir, 'o', 'take 01.mp4'))), a);
  assert.equal(fs.readFileSync(path.join(dir, 'o', 'ação.txt'), 'utf8'), 'olá mundo');
});
