import test from 'node:test';
import assert from 'node:assert/strict';
import { sentenceEnds, segmentsInRange, toVideoTimeline, describeTake, slugify, firstSentences, cleanSpeech, dedupeRepeats, hookScore, hookStarts } from '../public/video/transcript.js';

test('fim de frase: pontuação ou pausa de 0,5 s, nunca no meio da frase', () => {
  const segs = [
    { start: 0, end: 2, text: 'Olá, tudo bem.' },
    { start: 2.1, end: 4, text: 'estou testando' },
    { start: 4.9, end: 6, text: 'o corte' },
  ];
  assert.deepEqual(sentenceEnds(segs), [2, 4]);
});

test('segmentsInRange pega tudo que se sobrepõe ao intervalo', () => {
  const segs = [{ start: 0, end: 3, text: 'a' }, { start: 3, end: 8, text: 'b' }, { start: 8, end: 9, text: 'c' }];
  assert.deepEqual(segmentsInRange(segs, 2.5, 8).map((s) => s.text), ['a', 'b']);
});

test('áudio bom mapeado para a linha do tempo do vídeo (good = offset + rate * video)', () => {
  // vídeo começa 10 s dentro do áudio bom, sem deriva
  const v = toVideoTimeline([{ start: 0, end: 5, text: 'x' }, { start: 20, end: 25, text: 'y' }], { offsetSec: 10, rate: 1, windowStart: 10, duration: 30 });
  assert.deepEqual(v.map((s) => [s.start, s.end]), [[0, 5], [20, 25]]);
  // com deriva: rate 1.0001, a janela começa em 10 s
  const d = toVideoTimeline([{ start: 1000, end: 1001, text: 'z' }], { offsetSec: 10, rate: 1.0001, windowStart: 10, duration: 2000 });
  assert.ok(Math.abs(d[0].start - (1000 + 10 - 10) / 1.0001) < 1e-9);
});

test('título com palavras-chave, sem stopwords; trecho com o começo da fala', () => {
  const segs = [
    { start: 0, end: 3, text: 'A casa da prefeitura.' },
    { start: 3, end: 6, text: 'A prefeitura abriu a casa nova do bairro.' },
  ];
  const d = describeTake(segs);
  assert.match(d.title, /Prefeitura/);
  assert.match(d.title, /Casa/);
  assert.doesNotMatch(d.title, /\bDa\b|\bA\b/);
  assert.equal(d.excerpt, 'A casa da prefeitura. A prefeitura abriu a casa nova do bairro.');
});

test('take sem fala tem título padrão', () => {
  assert.equal(describeTake([]).title, 'Sem fala');
  assert.equal(describeTake([{ start: 0, end: 1, text: '  ' }]).title, 'Sem fala');
});

test('trecho longo é cortado em palavra e recebe reticências', () => {
  const long = 'Palavra '.repeat(60).trim();
  const f = firstSentences(long, 160);
  assert.ok(f.length <= 161, String(f.length));
  assert.ok(f.endsWith('…'));
});

test('nome de arquivo: sem acento, minúsculo, hífens', () => {
  assert.equal(slugify('Casa · Prefeitura · Abriu'), 'casa-prefeitura-abriu');
  assert.equal(slugify('Ação, Êxito!'), 'acao-exito');
  assert.equal(slugify(''), '');
  assert.ok(slugify('x'.repeat(200)).length <= 40);
});

test('marcações do Whisper ([Música], ♪) não viram fala nem título', () => {
  assert.equal(cleanSpeech('[Música]'), '');
  assert.equal(cleanSpeech('♪ ♫'), '');
  assert.equal(cleanSpeech('(risos) Oi, tudo bem?'), 'Oi, tudo bem?');
  const d = describeTake([{ start: 0, end: 5, text: '[Música]' }, { start: 5, end: 9, text: '[Música] [Música]' }]);
  assert.equal(d.title, 'Sem fala');
  assert.equal(d.speech, false);
  assert.equal(d.excerpt, '');
  const v = toVideoTimeline([{ start: 0, end: 5, text: '[Música]' }, { start: 5, end: 8, text: 'Olá.' }], { duration: 20 });
  assert.equal(v.length, 1);
  assert.equal(v[0].text, 'Olá.');
});

test('fim de frase ignora marcação', () => {
  assert.deepEqual(sentenceEnds([{ start: 0, end: 3, text: 'Oi.' }, { start: 3, end: 6, text: '[Música]' }]), [3]);
});

test('repetições em loop do Whisper são reduzidas', () => {
  const t = dedupeRepeats('Você gosta. o que você quer dizer, o que você quer dizer, o que você quer dizer.');
  assert.equal(t, 'Você gosta. o que você quer dizer.');
  assert.equal(dedupeRepeats('nada se repete aqui'), 'nada se repete aqui');
});

test('gancho: pergunta, número e palavras de atenção pontuam; enchimento não', () => {
  assert.ok(hookScore('Qual é o maior erro de 2 pessoas?') > hookScore('Então, né, aí a gente foi'));
  assert.equal(hookScore(''), 0);
  assert.ok(hookScore('O segredo que ninguém conta') >= 0.3);
});

test('título do take é a frase de gancho quando ela existe', () => {
  const d = describeTake([{ start: 0, end: 3, text: 'A escola abre em março.' }, { start: 3, end: 6, text: 'Você sabe qual é o erro mais comum?' }]);
  assert.equal(d.title, 'Você sabe qual é o erro mais comum?');
  assert.equal(d.hook, d.title);
});
