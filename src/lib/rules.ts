import { supabase } from './supabase';
import { humanizeDbError } from './db';

export interface TransactionRule {
  id: string;
  /** null = the account is the whole rule: "anything landing here is X". */
  match_text: string | null;
  category_id: string | null;
  /** null = applies in any account. */
  account_id: string | null;
  /** null = money moving either way. */
  direction: 'inflow' | 'outflow' | null;
  transaction_type: 'expense' | 'income' | 'adjustment' | null;
  is_explicit: boolean;
  hit_count: number;
}

function fail(error: { message: string } | null): void {
  if (error) throw new Error(humanizeDbError(error.message));
}

/**
 * Normalized match key. Bank descriptions carry noise — store numbers, city,
 * card suffix — so matching is done on a squashed, lowercased form and by
 * containment rather than equality.
 */
export function normalize(description: string): string {
  return description.toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
}

export async function getRules(): Promise<TransactionRule[]> {
  const { data, error } = await supabase
    .from('merchant_rules')
    .select('id, match_text, category_id, account_id, direction, transaction_type, is_explicit, hit_count')
    .order('is_explicit', { ascending: false })
    .order('hit_count', { ascending: false });
  fail(error);
  return (data ?? []) as TransactionRule[];
}

export interface RuleInput {
  /** Empty or absent = an account-only rule. */
  matchText?: string;
  type: 'expense' | 'income' | 'adjustment';
  categoryId: string | null;
  /** null = applies in any account. */
  accountId?: string | null;
  /** null = money moving either way. */
  direction?: 'inflow' | 'outflow' | null;
}

/**
 * States a rule outright: "anything matching this is always that."
 *
 * Upserts on text *and* account, so the same words can mean different things in
 * different accounts — "Deposit" is reliably a paycheck in SoFi and could be
 * anything in BMO. Re-stating a rule for the same account edits it rather than
 * creating a near-duplicate that would then race the original.
 */
export async function saveRule(userId: string, r: RuleInput): Promise<void> {
  const key = r.matchText ? normalize(r.matchText) : '';

  // Either the words or the account has to identify what the rule is about. A
  // rule with neither would silently reclassify everything the user owns.
  if (!key && !r.accountId) {
    throw new Error('Give the rule something to match on — words, an account, or both.');
  }
  if (key && key.length < 3) {
    throw new Error('Give the rule at least three characters to match on.');
  }

  const { error } = await supabase.from('merchant_rules').upsert(
    {
      user_id: userId,
      match_text: key || null,
      account_id: r.accountId ?? null,
      direction: r.direction ?? null,
      transaction_type: r.type,
      category_id: r.type === 'adjustment' ? null : r.categoryId,
      is_explicit: true,
    },
    { onConflict: 'user_id,match_text,account_id,direction' },
  );
  fail(error);
}

/**
 * Picks the rule that should win for a description in a given account.
 *
 * An account-specific rule beats a general one — the specific rule is the more
 * deliberate statement. Among equals, the longer match text wins: "trader joes
 * gas" is a sharper claim than "trader joes".
 */
export function resolveRule(
  rules: TransactionRule[], description: string | null, accountId: string | null,
  amountCents?: number,
): TransactionRule | null {
  const haystack = normalize(description ?? '');

  const hits = rules.filter((r) => {
    if (r.account_id !== null && r.account_id !== accountId) return false;
    if (r.direction && amountCents !== undefined) {
      const moving = amountCents > 0 ? 'inflow' : 'outflow';
      if (r.direction !== moving) return false;
    }
    if (r.match_text === null) return r.account_id !== null;
    return Boolean(haystack) && haystack.includes(r.match_text);
  });
  if (hits.length === 0) return null;

  // Same order as the importer: text+account, then text, then a blanket
  // account rule last. Kept in step with matchRule() in _shared/simplefin.ts.
  const tier = (r: TransactionRule) =>
    r.match_text !== null && r.account_id !== null ? 3
    : r.match_text !== null ? 2
    : 1;

  return hits.reduce((best, r) => {
    if (tier(r) !== tier(best)) return tier(r) > tier(best) ? r : best;
    const len = (x: TransactionRule) => x.match_text?.length ?? 0;
    if (len(r) !== len(best)) return len(r) > len(best) ? r : best;
    return best.is_explicit ? best : r;
  });
}

export async function deleteRule(id: string): Promise<void> {
  const { error } = await supabase.from('merchant_rules').delete().eq('id', id);
  fail(error);
}

/**
 * Applies a rule to transactions already imported, so flagging something takes
 * effect on what's in front of you rather than only on next month's import.
 * Returns how many it changed.
 */
export async function applyRuleToExisting(
  matchText: string | null | undefined,
  type: 'expense' | 'income' | 'adjustment',
  categoryId: string | null,
  accountId?: string | null,
  direction?: 'inflow' | 'outflow' | null,
): Promise<number> {
  const key = matchText ? normalize(matchText) : '';
  let q = supabase
    .from('transactions')
    .update({
      type,
      category_id: type === 'adjustment' ? null : categoryId,
    })
    .is('confirmed_at', null);

  // An account-only rule has no text to filter on — the account is the filter.
  if (key) q = q.ilike('description', `%${key}%`);

  // A rule scoped to one account must not rewrite rows in the others.
  if (accountId) q = q.eq('account_id', accountId);

  // Sign carries the direction: positive is money in.
  if (direction === 'inflow') q = q.gt('amount_cents', 0);
  if (direction === 'outflow') q = q.lt('amount_cents', 0);

  const { data, error } = await q.select('id');
  fail(error);
  return data?.length ?? 0;
}

// ─────────────────────────────────────────────────────────────────────────
// Transfer rules — "payments to this card come out of that checking account."
//
// Distinct from merchant rules: those classify one transaction, these pair two.
// ─────────────────────────────────────────────────────────────────────────

export interface TransferRule {
  id: string;
  name: string;
  trigger_account_id: string;
  trigger_direction: 'inflow' | 'outflow';
  counterpart_account_id: string;
  match_text: string | null;
  min_amount_cents: number;
  active: boolean;
}

export interface TransferRuleInput {
  name: string;
  triggerAccountId: string;
  triggerDirection: 'inflow' | 'outflow';
  counterpartAccountId: string;
  matchText: string | null;
  minAmountCents: number;
}

export async function getTransferRules(): Promise<TransferRule[]> {
  const { data, error } = await supabase
    .from('transfer_rules')
    .select('id, name, trigger_account_id, trigger_direction, counterpart_account_id, match_text, min_amount_cents, active')
    .order('name');
  fail(error);
  return (data ?? []) as TransferRule[];
}

export async function saveTransferRule(
  userId: string, r: TransferRuleInput, id?: string,
): Promise<void> {
  const row = {
    user_id: userId,
    name: r.name.trim(),
    trigger_account_id: r.triggerAccountId,
    trigger_direction: r.triggerDirection,
    counterpart_account_id: r.counterpartAccountId,
    match_text: r.matchText?.trim() || null,
    min_amount_cents: r.minAmountCents,
  };
  const { error } = id
    ? await supabase.from('transfer_rules').update(row).eq('id', id)
    : await supabase.from('transfer_rules').insert(row);
  fail(error);
}

export async function deleteTransferRule(id: string): Promise<void> {
  const { error } = await supabase.from('transfer_rules').delete().eq('id', id);
  fail(error);
}
