import { supabase } from './supabase';
import { humanizeDbError } from './db';

export interface TransactionRule {
  id: string;
  match_text: string;
  category_id: string | null;
  /** null = applies in any account. */
  account_id: string | null;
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
    .select('id, match_text, category_id, account_id, transaction_type, is_explicit, hit_count')
    .order('is_explicit', { ascending: false })
    .order('hit_count', { ascending: false });
  fail(error);
  return (data ?? []) as TransactionRule[];
}

export interface RuleInput {
  matchText: string;
  type: 'expense' | 'income' | 'adjustment';
  categoryId: string | null;
  /** null = applies in any account. */
  accountId?: string | null;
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
  const key = normalize(r.matchText);
  if (key.length < 3) throw new Error('Give the rule at least three characters to match on.');

  const { error } = await supabase.from('merchant_rules').upsert(
    {
      user_id: userId,
      match_text: key,
      account_id: r.accountId ?? null,
      transaction_type: r.type,
      category_id: r.type === 'adjustment' ? null : r.categoryId,
      is_explicit: true,
    },
    { onConflict: 'user_id,match_text,account_id' },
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
): TransactionRule | null {
  const haystack = normalize(description ?? '');
  if (!haystack) return null;

  const hits = rules.filter(
    (r) => haystack.includes(r.match_text)
      && (r.account_id === null || r.account_id === accountId),
  );
  if (hits.length === 0) return null;

  return hits.reduce((best, r) => {
    const specific = (x: TransactionRule) => (x.account_id === null ? 0 : 1);
    if (specific(r) !== specific(best)) return specific(r) > specific(best) ? r : best;
    if (r.match_text.length !== best.match_text.length) {
      return r.match_text.length > best.match_text.length ? r : best;
    }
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
  matchText: string, type: 'expense' | 'income' | 'adjustment', categoryId: string | null,
  accountId?: string | null,
): Promise<number> {
  const key = normalize(matchText);
  let q = supabase
    .from('transactions')
    .update({
      type,
      category_id: type === 'adjustment' ? null : categoryId,
    })
    .is('confirmed_at', null)
    .ilike('description', `%${key}%`);

  // A rule scoped to one account must not rewrite rows in the others.
  if (accountId) q = q.eq('account_id', accountId);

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
