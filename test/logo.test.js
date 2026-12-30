import { test } from 'node:test';
import assert from 'node:assert/strict';
import { logoSpot, LOGO_SIZES } from '../public/video/captions.js';

test('sem escolha, o logo fica onde sempre ficou', () => {
  const v = logoSpot(true);
  assert.ok(Math.abs(v.left + v.width - (1 - 0.055)) < 1e-9 && v.top === 0.135);
});

test('em qualquer posição e tamanho o logo fica dentro da área livre', () => {
  for (const vertical of [true, false]) for (const logoSize of Object.keys(LOGO_SIZES)) for (const logoX of [-1, 0, 0.5, 1, 9]) for (const logoY of [0, 0.5, 1]) {
    const s = logoSpot(vertical, { logoX, logoY, logoSize });
    assert.ok(s.left >= 0.029 && s.left + s.width <= 0.971, `${logoX} ${s.left}`);
    assert.ok(s.top >= (vertical ? 0.134 : 0.049) && s.top + s.height <= (vertical ? 0.831 : 0.951), `${logoY} ${s.top}`);
  }
});
