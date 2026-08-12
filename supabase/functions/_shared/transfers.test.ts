import test from 'node:test';
import assert from 'node:assert/strict';
import {
  findCounterpart, matchTransferRule, planTransfer, type TransferRuleLike, type TxLike,
} from './transfers.ts';

const CARD = 'acct-discover';
const CHECKING = 'acct-bmo';

const payRule: TransferRuleLike = {
  id: 'r1',
  trigger_account_id: CARD,
  trigger_direction: 'inflow',
  counterpart_account_id: CHECKING,
  match_text: null,
  min_amount_cents: 1000,
};

const tx = (over: Partial<TxLike> = {}): TxLike => ({
  id: 't1', account_id: CARD, amount_cents: 20_000,
  occurred_on: '2026-08-10', description: 'PAYMENT THANK YOU', ...over,
});

test('a card payment matches its rule', () => {
  assert.equal(matchTransferRule([payRule], tx())?.id, 'r1');
});

test('a purchase on the same card does not', () => {
  // Money out of the card is spending, not a payment.
  assert.equal(matchTransferRule([payRule], tx({ amount_cents: -4_599 })), null);
});

test('small amounts are left alone', () => {
  // A $2 refund arrives as an inflow too; the floor is what stops it being
  // reclassified as a payment.
  assert.equal(matchTransferRule([payRule], tx({ amount_cents: 200 })), null);
});

test('a rule on another account does not fire', () => {
  assert.equal(matchTransferRule([payRule], tx({ account_id: 'acct-sofi' })), null);
});

test('match text is honoured, case-insensitively', () => {
  const specific = { ...payRule, id: 'r2', match_text: 'AUTOPAY' };
  assert.equal(matchTransferRule([specific], tx({ description: 'autopay received' }))?.id, 'r2');
  assert.equal(matchTransferRule([specific], tx({ description: 'PAYMENT THANK YOU' })), null);
});

test('a specific rule beats a blanket one', () => {
  const blanket = payRule;
  const specific = { ...payRule, id: 'r2', match_text: 'autopay' };
  const got = matchTransferRule([blanket, specific], tx({ description: 'AUTOPAY 4821' }));
  assert.equal(got?.id, 'r2');
});

test('the counterpart must be the exact opposite amount', () => {
  const candidates: TxLike[] = [
    { id: 'c1', account_id: CHECKING, amount_cents: -19_999, occurred_on: '2026-08-10', description: '' },
    { id: 'c2', account_id: CHECKING, amount_cents: -20_000, occurred_on: '2026-08-11', description: '' },
  ];
  assert.equal(findCounterpart(candidates, tx(), payRule)?.id, 'c2');
});

test('the closest date wins when several match', () => {
  const candidates: TxLike[] = [
    { id: 'far',   account_id: CHECKING, amount_cents: -20_000, occurred_on: '2026-08-14', description: '' },
    { id: 'close', account_id: CHECKING, amount_cents: -20_000, occurred_on: '2026-08-09', description: '' },
  ];
  assert.equal(findCounterpart(candidates, tx(), payRule)?.id, 'close');
});

test('a distant match is not a match', () => {
  const candidates: TxLike[] = [
    { id: 'c1', account_id: CHECKING, amount_cents: -20_000, occurred_on: '2026-07-02', description: '' },
  ];
  assert.equal(findCounterpart(candidates, tx(), payRule), null);
});

test('a row already in a transfer is not reused', () => {
  const candidates: TxLike[] = [
    { id: 'c1', account_id: CHECKING, amount_cents: -20_000, occurred_on: '2026-08-10',
      description: '', transfer_group_id: 'existing' },
  ];
  assert.equal(findCounterpart(candidates, tx(), payRule), null);
});

test('the counterpart must be on the account the rule names', () => {
  const candidates: TxLike[] = [
    { id: 'c1', account_id: 'acct-sofi', amount_cents: -20_000, occurred_on: '2026-08-10', description: '' },
  ];
  assert.equal(findCounterpart(candidates, tx(), payRule), null);
});

test('pairs with the real other side when the account is synced', () => {
  const candidates: TxLike[] = [
    { id: 'c1', account_id: CHECKING, amount_cents: -20_000, occurred_on: '2026-08-10', description: '' },
  ];
  const plan = planTransfer([payRule], tx(), candidates, () => true);
  assert.equal(plan.action, 'pair');
  assert.equal(plan.action === 'pair' && plan.counterpartId, 'c1');
});

test('invents the other side only when nothing will ever report it', () => {
  // BMO cannot sync, so no bank will ever tell us about the withdrawal.
  assert.equal(planTransfer([payRule], tx(), [], () => false).action, 'create');
});

test('a synced counterpart with no match yet is left for a later run', () => {
  // The withdrawal may not have posted. Inventing one now would double-count
  // it the moment the bank reports the real thing.
  assert.equal(planTransfer([payRule], tx(), [], () => true).action, 'none');
});

test('a transaction already in a transfer group is never touched again', () => {
  const already = tx({ transfer_group_id: 'g1' });
  assert.equal(planTransfer([payRule], already, [], () => false).action, 'none');
});
