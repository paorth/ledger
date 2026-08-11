import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  amountToCents, decodeSetupToken, mapTransaction, matchCategory, matchRule, toDateString,
} from './simplefin.ts';

test('amounts convert to exact cents', () => {
  assert.equal(amountToCents('-24.62'), -2462);
  assert.equal(amountToCents('1026.20'), 102620);
  assert.equal(amountToCents('0.01'), 1);
  assert.equal(amountToCents('-0.01'), -1);
  assert.equal(amountToCents('100'), 10000);
  assert.equal(amountToCents('9.5'), 950);
});

test('bad amounts return null rather than a wrong number', () => {
  for (const bad of ['', 'abc', '1.2.3', '$5.00', '1,000.00', '--5']) {
    assert.equal(amountToCents(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
});

test('the float trap, again', () => {
  assert.equal(amountToCents('0.1')! + amountToCents('0.2')!, amountToCents('0.30'));
});

test('setup tokens decode to a claim URL', () => {
  const url = 'https://bridge.simplefin.org/simplefin/claim/DEMO';
  assert.equal(decodeSetupToken(btoa(url)), url);
});

test('bogus setup tokens are rejected', () => {
  assert.throws(() => decodeSetupToken(''));
  assert.throws(() => decodeSetupToken(btoa('ftp://nope.example.com')));
  assert.throws(() => decodeSetupToken('!!!not base64!!!'));
});

test('a debit maps to a negative expense', () => {
  const m = mapTransaction({
    id: 'txn-1', posted: 1785542400, amount: '-246.27', payee: 'COSTCO WHSE #1234',
  })!;
  assert.equal(m.type, 'expense');
  assert.equal(m.amount_cents, -24627);
  assert.equal(m.description, 'COSTCO WHSE #1234');
  assert.equal(m.is_pending, false);
});

test('a credit maps to positive income', () => {
  const m = mapTransaction({ id: 'txn-2', posted: 1785542400, amount: '1026.20', description: 'LM PAYROLL' })!;
  assert.equal(m.type, 'income');
  assert.equal(m.amount_cents, 102620);
});

test('unusable transactions are skipped, not guessed at', () => {
  assert.equal(mapTransaction({ id: '', posted: 1, amount: '-5' } as never), null);
  assert.equal(mapTransaction({ id: 'x', posted: 1785542400, amount: 'junk' }), null);
  assert.equal(mapTransaction({ id: 'x', posted: 0, amount: '-5' }), null);
  assert.equal(mapTransaction({ id: 'x', posted: 1785542400, amount: '0.00' }), null);
});

test('pending is carried through', () => {
  const m = mapTransaction({ id: 't', posted: 1785542400, amount: '-9.49', pending: true })!;
  assert.equal(m.is_pending, true);
});

test('dates come out as YYYY-MM-DD', () => {
  assert.equal(toDateString(1785542400), '2026-08-01');
});

test('merchant rules match noisy bank descriptions', () => {
  const rules = [
    { match_text: 'costco', category_id: 'food' },
    { match_text: 'costco gas', category_id: 'gas' },
    { match_text: 'chipotle', category_id: 'food' },
  ];
  assert.equal(matchCategory(rules, 'COSTCO WHSE #1234 DENVER CO'), 'food');
  // Longest rule wins, so the more specific category beats the general one.
  assert.equal(matchCategory(rules, 'COSTCO GAS #55 FORT COLLINS'), 'gas');
  assert.equal(matchCategory(rules, 'SOME UNKNOWN MERCHANT'), null);
  assert.equal(matchCategory(rules, 'ab'), null);
});

test('an account-scoped rule beats a general one', () => {
  const rules = [
    { match_text: 'deposit', category_id: 'misc', account_id: null,
      transaction_type: 'adjustment' as const },
    { match_text: 'deposit', category_id: 'wages', account_id: 'sofi',
      transaction_type: 'income' as const },
  ];
  // In SoFi the specific rule wins: it's the paycheck.
  assert.equal(matchRule(rules, 'DEPOSIT', 'sofi')?.transaction_type, 'income');
  // Anywhere else the general rule still applies.
  assert.equal(matchRule(rules, 'DEPOSIT', 'bmo')?.transaction_type, 'adjustment');
});

test('a rule bound to one account never fires in another', () => {
  const rules = [
    { match_text: 'paycheck', category_id: 'wages', account_id: 'sofi',
      transaction_type: 'income' as const },
  ];
  assert.equal(matchRule(rules, 'PAYCHECK FROM JOB', 'sofi')?.category_id, 'wages');
  assert.equal(matchRule(rules, 'PAYCHECK FROM JOB', 'bmo'), null);
  // No account context at all must not leak a scoped rule either.
  assert.equal(matchRule(rules, 'PAYCHECK FROM JOB'), null);
});

test('the matched rule carries its own type, even sharing a category', () => {
  // The old lookup found the first rule with the category, which picked the
  // wrong type whenever two rules shared one.
  const rules = [
    { match_text: 'venmo', category_id: 'misc', account_id: null,
      transaction_type: 'adjustment' as const },
    { match_text: 'lima coffee', category_id: 'misc', account_id: null,
      transaction_type: 'expense' as const },
  ];
  assert.equal(matchRule(rules, 'SQ *LIMA COFFEE #14')?.transaction_type, 'expense');
});

test('longer match text still wins within the same scope', () => {
  const rules = [
    { match_text: 'costco', category_id: 'food', account_id: null },
    { match_text: 'costco gas', category_id: 'gas', account_id: null },
  ];
  assert.equal(matchRule(rules, 'COSTCO GAS #55 FORT COLLINS')?.category_id, 'gas');
});
