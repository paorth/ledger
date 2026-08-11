import { supabase } from './supabase';
import type {
  Account, AccountBalance, BudgetPeriod, BudgetStatus,
  AccountKind, Category, CategoryKind, MerchantRule, Profile, Transaction,
  TransactionType,
} from './types';

/**
 * Turns database constraint failures into something a person can act on.
 *
 * A user should never see "duplicate key value violates unique constraint
 * categories_user_id_name_key" — it names an internal object and doesn't say
 * what to do. The constraints themselves stay strict; only the wording changes.
 */
export function humanizeDbError(message: string): string {
  if (/categories_user_name_kind_active|categories_user_id_name_key/.test(message)) {
    return 'You already have a category with that name. Pick a different one.';
  }
  if (/accounts_name_not_blank|categories_name_not_blank/.test(message)) {
    return 'Give it a name first.';
  }
  if (/transactions_expense_is_negative|transactions_income_is_positive/.test(message)) {
    return 'That amount goes the wrong way for this type of transaction.';
  }
  if (/transactions_amount_nonzero/.test(message)) {
    return "A transaction can't be zero.";
  }
  if (/transactions_category_matches_type/.test(message)) {
    return 'Pick a category that matches whether this is money in or out.';
  }
  if (/accounts_credit_limit_only_on_liabilities/.test(message)) {
    return 'Only credit cards and loans can have a credit limit.';
  }
  if (/transfer_rules_distinct_accounts/.test(message)) {
    return 'A transfer needs two different accounts.';
  }
  if (/violates row-level security/.test(message)) {
    return "You don't have access to that.";
  }
  if (/duplicate key value/.test(message)) {
    return 'That already exists.';
  }
  return message;
}

function unwrap<T>({ data, error }: { data: T | null; error: { message: string } | null }): T {
  if (error) throw new Error(humanizeDbError(error.message));
  if (data === null) throw new Error('No data returned');
  return data;
}

// ── Reads ──────────────────────────────────────────────────────────────────

export async function getProfile(): Promise<Profile> {
  return unwrap(await supabase.from('profiles').select('*').single());
}

export async function setExpectedSpare(cents: number): Promise<void> {
  const { data: session } = await supabase.auth.getUser();
  const id = session.user?.id;
  if (!id) throw new Error('Not signed in.');
  const { error } = await supabase.from('profiles')
    .update({ expected_spare_cents: cents }).eq('id', id);
  if (error) throw new Error(humanizeDbError(error.message));
}

export async function getAccounts(): Promise<Account[]> {
  return unwrap(
    await supabase.from('accounts').select('*').eq('archived', false).order('sort_order'),
  );
}

export async function getBalances(): Promise<AccountBalance[]> {
  return unwrap(
    await supabase.from('account_balances').select('*').eq('archived', false).order('name'),
  );
}

export async function getCategories(): Promise<Category[]> {
  return unwrap(
    await supabase.from('categories').select('*').eq('archived', false).order('sort_order'),
  );
}

export async function getMerchantRules(): Promise<MerchantRule[]> {
  return unwrap(
    await supabase.from('merchant_rules').select('*').order('hit_count', { ascending: false }),
  );
}

/** Everything a ledger row actually renders — no more. */
const TRANSACTION_COLUMNS =
  'id,user_id,account_id,category_id,type,amount_cents,occurred_on,description,notes,source,sync_account_id,external_id,is_pending,confirmed_at,transfer_group_id,reconciliation_id,recurring_rule_id,created_at';

export interface LedgerFilter {
  year?: number;
  month?: number;
  categoryId?: string;
  accountId?: string;
  /** Only transactions still awaiting confirmation. */
  unconfirmedOnly?: boolean;
  limit?: number;
}

export async function getTransactions(filter: LedgerFilter = {}): Promise<Transaction[]> {
  // Named columns rather than select('*') — this is the heaviest query in the
  // app and the free tier bills egress.
  let q = supabase.from('transactions').select(TRANSACTION_COLUMNS);

  if (filter.year && filter.month) {
    const start = `${filter.year}-${String(filter.month).padStart(2, '0')}-01`;
    // First day of the following month, exclusive — avoids month-length bugs.
    const nextMonth = filter.month === 12 ? 1 : filter.month + 1;
    const nextYear = filter.month === 12 ? filter.year + 1 : filter.year;
    const end = `${nextYear}-${String(nextMonth).padStart(2, '0')}-01`;
    q = q.gte('occurred_on', start).lt('occurred_on', end);
  }
  if (filter.categoryId) q = q.eq('category_id', filter.categoryId);
  if (filter.accountId) q = q.eq('account_id', filter.accountId);
  if (filter.unconfirmedOnly) q = q.is('confirmed_at', null);

  return unwrap(
    await q
      .order('occurred_on', { ascending: false })
      .order('created_at', { ascending: false })
      .limit(filter.limit ?? 250),
  );
}

/**
 * Just enough to draw the month's spend trend. The dashboard used to pull every
 * column of up to a thousand rows to compute a sparkline from four of them.
 */
export interface TrendPoint {
  occurred_on: string;
  amount_cents: number;
  type: TransactionType;
  account_id: string;
  confirmed_at: string | null;
}

export async function getMonthTrend(year: number, month: number): Promise<TrendPoint[]> {
  const start = `${year}-${String(month).padStart(2, '0')}-01`;
  const nextMonth = month === 12 ? 1 : month + 1;
  const nextYear = month === 12 ? year + 1 : year;
  const end = `${nextYear}-${String(nextMonth).padStart(2, '0')}-01`;

  return unwrap(
    await supabase.from('transactions')
      .select('occurred_on,amount_cents,type,account_id,confirmed_at')
      .gte('occurred_on', start).lt('occurred_on', end)
      .limit(2000),
  );
}

/** Ensures a budget period row exists for the month, then returns its status. */
export async function getBudget(
  userId: string, year: number, month: number,
): Promise<{ period: BudgetPeriod; rows: BudgetStatus[] }> {
  const existing = await supabase
    .from('budget_periods').select('*')
    .eq('year', year).eq('month', month).maybeSingle();
  if (existing.error) throw new Error(existing.error.message);

  const period: BudgetPeriod = existing.data ?? unwrap<BudgetPeriod>(
    await supabase.from('budget_periods')
      .insert({ user_id: userId, year, month })
      .select().single(),
  );

  const rows = unwrap(
    await supabase.from('budget_status').select('*')
      .eq('year', year).eq('month', month).order('category_name'),
  ) as BudgetStatus[];

  return { period, rows };
}

// ── Writes ─────────────────────────────────────────────────────────────────

export interface NewTransaction {
  accountId: string;
  categoryId: string;
  type: Extract<TransactionType, 'expense' | 'income'>;
  /** Always a positive magnitude — the sign is applied here, once. */
  amountCents: number;
  occurredOn: string;
  description?: string;
  notes?: string;
}

export async function addTransaction(userId: string, t: NewTransaction): Promise<Transaction> {
  const magnitude = Math.abs(t.amountCents);
  const row = unwrap<Transaction>(
    await supabase.from('transactions').insert({
      user_id: userId,
      account_id: t.accountId,
      category_id: t.categoryId,
      type: t.type,
      // The one place the sign convention is applied. Everything downstream
      // (balances, budgets, net worth) just sums.
      amount_cents: t.type === 'expense' ? -magnitude : magnitude,
      occurred_on: t.occurredOn,
      description: t.description?.trim() || null,
      notes: t.notes?.trim() || null,
    }).select().single(),
  );

  if (t.description?.trim()) {
    await rememberMerchant(userId, t.description.trim(), t.categoryId, t.accountId);
  }
  return row;
}

export interface TransactionEdit {
  accountId: string;
  categoryId: string | null;
  /** Optional reclassification — e.g. promoting an imported adjustment to income. */
  type?: TransactionType;
  /** Positive magnitude — the sign is derived from the existing type. */
  amountCents: number;
  occurredOn: string;
  description?: string;
  notes?: string;
}

/**
 * Edits an existing transaction.
 *
 * The sign is re-derived from the row's type rather than trusted from the
 * form, so an edit can never flip an expense into something that increases a
 * balance. The database enforces the same rule; this just fails earlier.
 */
export async function updateTransaction(
  id: string, type: TransactionType, edit: TransactionEdit,
): Promise<void> {
  const nextType = edit.type ?? type;
  const magnitude = Math.abs(edit.amountCents);
  const signed =
    nextType === 'expense' ? -magnitude
    : nextType === 'income' ? magnitude
    // Transfers and adjustments keep whatever direction they already had.
    : edit.amountCents;

  const { error } = await supabase.from('transactions').update({
    account_id: edit.accountId,
    type: nextType,
    // Adjustments and transfers must carry no category; expenses and income must.
    category_id: nextType === 'expense' || nextType === 'income' ? edit.categoryId : null,
    amount_cents: signed,
    occurred_on: edit.occurredOn,
    description: edit.description?.trim() || null,
    notes: edit.notes?.trim() || null,
  }).eq('id', id);

  if (error) throw new Error(humanizeDbError(error.message));
}

export async function deleteTransaction(id: string): Promise<void> {
  const { error } = await supabase.from('transactions').delete().eq('id', id);
  if (error) throw new Error(humanizeDbError(error.message));
}

/** Moves money between two of the user's own accounts. Never counts as spending. */
export async function addTransfer(
  userId: string,
  fromAccountId: string, toAccountId: string,
  amountCents: number, occurredOn: string, description?: string,
): Promise<void> {
  const magnitude = Math.abs(amountCents);
  const groupId = crypto.randomUUID();
  const base = {
    user_id: userId, type: 'transfer' as const,
    occurred_on: occurredOn, transfer_group_id: groupId,
    description: description?.trim() || null,
  };
  const { error } = await supabase.from('transactions').insert([
    { ...base, account_id: fromAccountId, amount_cents: -magnitude },
    { ...base, account_id: toAccountId, amount_cents: magnitude },
  ]);
  if (error) throw new Error(humanizeDbError(error.message));
}

/**
 * "The bank actually says $X." Records the statement balance and writes a
 * single adjustment for the difference — replacing hand-entered balancing rows.
 */
export async function setAccountBalance(accountId: string, balanceCents: number): Promise<void> {
  const { error } = await supabase.rpc('set_account_balance', {
    p_account_id: accountId,
    p_balance_cents: balanceCents,
  });
  if (error) throw new Error(humanizeDbError(error.message));
}

export async function reconcileAccount(
  userId: string, accountId: string,
  statementCents: number, computedCents: number, occurredOn: string,
): Promise<number> {
  const delta = statementCents - computedCents;
  if (delta === 0) return 0;

  const rec = unwrap<{ id: string }>(
    await supabase.from('reconciliations').insert({
      user_id: userId, account_id: accountId, occurred_on: occurredOn,
      statement_balance_cents: statementCents,
      computed_balance_cents: computedCents,
    }).select().single(),
  );

  const { error } = await supabase.from('transactions').insert({
    user_id: userId, account_id: accountId, type: 'adjustment',
    amount_cents: delta, occurred_on: occurredOn,
    description: 'Balance adjustment', reconciliation_id: rec.id,
  });
  if (error) throw new Error(humanizeDbError(error.message));
  return delta;
}

// ── Accounts ───────────────────────────────────────────────────────────────

export interface AccountInput {
  name: string;
  kind: AccountKind;
  openingBalanceCents: number;
  creditLimitCents: number | null;
  color: string;
}

export async function createAccount(userId: string, a: AccountInput): Promise<Account> {
  return unwrap<Account>(
    await supabase.from('accounts').insert({
      user_id: userId,
      name: a.name.trim(),
      kind: a.kind,
      opening_balance_cents: a.openingBalanceCents,
      // The database rejects a credit limit on an asset account, so don't send one.
      credit_limit_cents: a.kind === 'credit_card' || a.kind === 'loan' ? a.creditLimitCents : null,
      color: a.color,
      sort_order: 99,
    }).select().single(),
  );
}

export async function updateAccount(id: string, a: AccountInput): Promise<void> {
  const { error } = await supabase.from('accounts').update({
    name: a.name.trim(),
    kind: a.kind,
    opening_balance_cents: a.openingBalanceCents,
    credit_limit_cents: a.kind === 'credit_card' || a.kind === 'loan' ? a.creditLimitCents : null,
    color: a.color,
  }).eq('id', id);
  if (error) throw new Error(humanizeDbError(error.message));
}

/**
 * Archives rather than deletes. Deleting an account would cascade its whole
 * transaction history — years of records gone to rename something.
 */
export async function archiveAccount(id: string): Promise<void> {
  const { error } = await supabase.from('accounts').update({ archived: true }).eq('id', id);
  if (error) throw new Error(humanizeDbError(error.message));
}

// ── Categories ─────────────────────────────────────────────────────────────

export interface CategoryInput {
  name: string;
  kind: CategoryKind;
  color: string;
}

export async function createCategory(userId: string, c: CategoryInput): Promise<Category> {
  const name = c.name.trim();

  // Adding back a category you hid earlier should revive it, not fail — and
  // reviving keeps its old transactions attached instead of orphaning them
  // under a name that looks identical.
  const { data: hidden } = await supabase
    .from('categories').select('*')
    .eq('kind', c.kind).eq('archived', true).ilike('name', name).maybeSingle();

  if (hidden) {
    const { error } = await supabase.from('categories')
      .update({ archived: false, color: c.color }).eq('id', hidden.id);
    if (error) throw new Error(humanizeDbError(error.message));
    return { ...hidden, archived: false, color: c.color } as Category;
  }

  return unwrap<Category>(
    await supabase.from('categories').insert({
      user_id: userId, name, kind: c.kind, color: c.color, sort_order: 50,
    }).select().single(),
  );
}

export async function updateCategory(id: string, c: CategoryInput): Promise<void> {
  const { error } = await supabase.from('categories')
    .update({ name: c.name.trim(), kind: c.kind, color: c.color }).eq('id', id);
  if (error) throw new Error(humanizeDbError(error.message));
}

/** Archived, not deleted — past transactions keep their category label. */
export async function archiveCategory(id: string): Promise<void> {
  const { error } = await supabase.from('categories').update({ archived: true }).eq('id', id);
  if (error) throw new Error(humanizeDbError(error.message));
}

export async function setAllocation(
  userId: string, periodId: string, categoryId: string, amountCents: number,
): Promise<void> {
  const { error } = await supabase.from('budget_allocations').upsert(
    { user_id: userId, period_id: periodId, category_id: categoryId, amount_cents: amountCents },
    { onConflict: 'period_id,category_id' },
  );
  if (error) throw new Error(humanizeDbError(error.message));
}

export async function setPeriodNotes(periodId: string, notes: string): Promise<void> {
  const { error } = await supabase
    .from('budget_periods').update({ notes: notes.trim() || null }).eq('id', periodId);
  if (error) throw new Error(humanizeDbError(error.message));
}

/**
 * Quick-add's memory. Keyed on a normalized description so "Costco Run" and
 * "costco run" are the same merchant.
 */
export function normalizeMerchant(description: string): string {
  return description.toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
}

async function rememberMerchant(
  userId: string, description: string, categoryId: string, accountId: string,
): Promise<void> {
  const key = normalizeMerchant(description);
  if (!key) return;

  const existing = await supabase
    .from('merchant_rules').select('*').eq('match_text', key).maybeSingle();

  if (existing.data) {
    await supabase.from('merchant_rules')
      .update({
        category_id: categoryId,
        account_id: accountId,
        hit_count: existing.data.hit_count + 1,
        updated_at: new Date().toISOString(),
      })
      .eq('id', existing.data.id);
  } else {
    await supabase.from('merchant_rules').insert({
      user_id: userId, match_text: key, category_id: categoryId, account_id: accountId,
    });
  }
}

/** Best match for what the user is typing, for pre-filling the category. */
export function matchMerchant(rules: MerchantRule[], description: string): MerchantRule | null {
  const key = normalizeMerchant(description);
  if (key.length < 3) return null;
  return (
    rules.find((r) => r.match_text === key) ??
    rules.find((r) => key.includes(r.match_text) || r.match_text.includes(key)) ??
    null
  );
}
