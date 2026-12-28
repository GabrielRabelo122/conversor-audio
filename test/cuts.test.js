import test from 'node:test';
import assert from 'node:assert/strict';
import { firstPhrase } from '../public/video/transcript.js';
import { pickCuts, endOnSentence } from '../public/video/planner-cuts.js';
import { buildCaptions, layoutFor, markStrong, splitLines, timedWords, captionSteps, cleanLook, styleLook, edgeFor, inkOn, STYLES, DEFAULT_LOOK } from '../public/video/captions.js';
import { buildCutArgs } from '../public/video/pipeline.js';

// Fala com uma pausa a cada 5 s, exceto entre 600 e 900 s (música, sem pausas).
const pauses = [];
for (let t = 5; t < 3600; t += 5) if (t < 600 || t > 900) pauses.push({ start: t, end: t + 0.6 });

test('gera a quantidade pedida, sem repetir, no tamanho certo e fora da música', () => {
  for (const [n, min, max] of [[1, 30, 60], [5, 30, 60], [12, 15, 30], [8, 60, 180]]) {
    const cuts = pickCuts(3600, { n, min, max, pauses });
    assert.equal(cuts.length, n);
    cuts.forEach((c, i) => {
      assert.ok(c.end - c.start >= min - 0.01 && c.end - c.start <= max + 0.01, JSON.stringify(c));
      if (i) assert.ok(c.start >= cuts[i - 1].end - 0.5);
      assert.ok(c.end <= 605 || c.start >= 895, `caiu na música: ${JSON.stringify(c)}`);
    });
  }
});

test('trocar o trecho não repete os que já existem', () => {
  const cuts = pickCuts(3600, { n: 5, min: 30, max: 60, pauses });
  const [other] = pickCuts(3600, { n: 1, min: 30, max: 60, pauses, avoid: cuts });
  assert.ok(cuts.every((c) => other.end <= c.start + 0.5 || other.start >= c.end - 0.5));
});

test('vídeo curto devolve só o que cabe', () => {
  assert.deepEqual(pickCuts(20, { n: 5, min: 30, max: 60 }), [{ start: 0, end: 20 }]);
  assert.ok(pickCuts(100, { n: 5, min: 30, max: 60 }).length <= 3);
  assert.equal(pickCuts(3600, { n: 6, min: 30, max: 60 }).length, 6, 'sem pausas, ainda corta');
});

const say = (text, step = 0.35) => text.split(' ').map((w, i) => ({ start: i * step, end: i * step + 0.3, text: w }));

test('legenda em blocos curtos, sem sobrepor, com destaque', () => {
  const caps = buildCaptions(say('A graça de Deus é suficiente para você. Nunca é tarde para voltar para casa, meu irmão.'), { duration: 7 });
  const { chars } = layoutFor(true, 'montserrat');
  caps.forEach((c, i) => {
    assert.ok(c.text.replace(/\*/g, '').length <= chars * 2);
    if (i) assert.ok(c.start >= caps[i - 1].end - 1e-9);
    assert.ok(c.end <= 7);
  });
  assert.equal(caps.map((c) => c.text.replace(/\*/g, '')).join(' '), 'A graça de Deus é suficiente para você. Nunca é tarde para voltar para casa, meu irmão.');
  assert.ok(caps.some((c) => /\*(graça|Deus)\*/.test(c.text)));
  const alone = buildCaptions(say('Nunca é tarde para voltar para casa.'), { duration: 5 }).map((c) => c.text.replace(/\*/g, ''));
  assert.deepEqual(alone, ['Nunca é tarde para', 'voltar para casa.']);
  assert.equal(markStrong('voltou para casa, Jesus.'), 'voltou para casa, *Jesus*.');
});

test('palavras da legenda: horário, destaque e texto corrigido', () => {
  const cap = { start: 1, end: 3, text: 'a *graça* basta', words: [{ start: 1 }, { start: 1.4 }, { start: 2.2 }] };
  assert.deepEqual(timedWords(cap), [{ text: 'a', strong: false, start: 1 }, { text: 'graça', strong: true, start: 1.4 }, { text: 'basta', strong: false, start: 2.2 }]);
  const fixed = timedWords({ ...cap, text: 'a *graça de Deus* basta' });
  assert.deepEqual(fixed.map((w) => w.strong), [false, true, true, true, false]);
  assert.ok(fixed.every((w, i) => w.start >= 1 && w.start < 3 && (!i || w.start > fixed[i - 1].start)));
  assert.deepEqual(captionSteps([cap], { mark: 'falada' }).map((s) => [s.start, s.end]), [[1, 1.4], [1.4, 2.2], [2.2, 3]]);
  assert.equal(captionSteps([cap], { mark: 'chave' }).length, 1);
  assert.deepEqual(splitLines([100, 100, 100, 100], 10, 500), [[0, 4]]);
  assert.deepEqual(splitLines([100, 100, 100, 100], 10, 300), [[0, 2], [2, 4]]);
});

test('aparência: valores estranhos voltam ao padrão, e o contraste é garantido', () => {
  assert.deepEqual(cleanLook({ font: 'x', mark: '__proto__', color: 'red', accent: 5, outline: 'sim' }), DEFAULT_LOOK);
  assert.equal(cleanLook({ color: '#ABCDEF' }).color, '#abcdef');
  for (const k of Object.keys(STYLES)) assert.deepEqual(cleanLook(styleLook(k)), styleLook(k));
  assert.equal(edgeFor('#101416'), '#ffffff');
  assert.equal(inkOn('#5f7a34'), '#ffffff');
  assert.equal(inkOn('#ffe600'), '#101416');
});

test('caminho compatível: em pé recorta e baixa o logo; deitado respeita o tamanho da origem', () => {
  const v = buildCutArgs({ video: 'v', sound: 's', start: 10, end: 40, vertical: true, frame: 0.2, info: { fps: 60, width: 1920, height: 1080 }, logo: 'l', captions: 'c', out: 'o' }).join(' ');
  assert.match(v, /scale=1080:1920.*fps=30.*overlay=W-w-59:259\[base\];\[base\]\[3:v\]overlay=0:0/);
  assert.match(v, /-map 1:a:0/);
  const h = buildCutArgs({ video: 'v', start: 0, end: 30, vertical: false, info: { width: 1280, height: 720 }, out: 'o' }).join(' ');
  assert.match(h, /scale=1280:720/);
  assert.ok(!h.includes('a:0'));
});

test('o corte termina no fim da frase, e o título é a primeira frase', () => {
  const words = say('Deus é bom. A graça basta para mim e para você. E mais uma coisa que ficou', 1);
  const lim = { min: 5, max: 14 };
  assert.equal(endOnSentence({ start: 0, end: 13 }, words, lim).end, 10.65); // "você." acaba em 10,3, mais um respiro
  assert.equal(endOnSentence({ start: 0, end: 13 }, words, { ...lim, min: 13 }).end, 10.65); // um pouco menor que o mínimo ainda vale
  assert.deepEqual(endOnSentence({ start: 0, end: 13 }, words, { ...lim, limit: 5 }), { start: 0, end: 13 });
  assert.equal(firstPhrase(words), 'Deus é bom');
  assert.equal(firstPhrase(say('uma frase muito comprida que passa bastante do tamanho que cabe no cartão do corte')), 'uma frase muito comprida que passa bastante do…');
});
