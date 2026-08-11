import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCents, formatCents, centsToInput } from './money.ts';

test('parses plain and messy input', () => {
  assert.equal(parseCents('24.63'), 2463);
  assert.equal(parseCents('0.01'), 1);
  assert.equal(parseCents('1234'), 123400);
  assert.equal(parseCents('$1,234.56'), 123456);
  assert.equal(parseCents(' 12.5 '), 1250);
  assert.equal(parseCents('.99'), 99);
  assert.equal(parseCents('-5'), -500);
});

test('truncates beyond two decimals rather than rounding into error', () => {
  assert.equal(parseCents('1.999'), 199);
  assert.equal(parseCents('0.005'), 0);
});

test('rejects junk', () => {
  for (const bad of ['', 'abc', '-', '.', '1.2.3', '12x']) {
    assert.equal(parseCents(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
});

test('the float trap this module exists to avoid', () => {
  // 0.1 + 0.2 !== 0.3 in floating point. In cents it is exact.
  assert.equal(parseCents('0.1')! + parseCents('0.2')!, parseCents('0.30'));
});

test('formats for display', () => {
  assert.equal(formatCents(127993), '$1,279.93');
  assert.equal(formatCents(0), '$0.00');
  assert.equal(formatCents(-18076), '-$180.76');
});

test('round-trips through the input format', () => {
  for (const cents of [0, 1, 99, 100, 2463, 123456, -18076, -5]) {
    assert.equal(parseCents(centsToInput(cents)), cents, `round-trip failed for ${cents}`);
  }
});

test('a realistic month sums exactly', () => {
  const month = ['746.99', '561.31', '784.95', '172.00', '279.27', '9.49', '180.76'];
  const total = month.reduce((sum, s) => sum + parseCents(s)!, 0);
  assert.equal(total, 273477);
  assert.equal(formatCents(total), '$2,734.77');
});
