/** Shapes returned by Supabase. Mirrors supabase/migrations/0001_init.sql. */

export type AccountKind =
  | 'checking' | 'savings' | 'cash' | 'credit_card' | 'investment' | 'loan';

export type TransactionType = 'expense' | 'income' | 'transfer' | 'adjustment';

export type CategoryKind = 'expense' | 'income';

export interface Profile {
  id: string;
  display_name: string | null;
  currency: string;
  income_goal_cents: number;
  /** User's rough estimate of monthly leftovers, for percentage goals. */
  expected_spare_cents: number;
  timezone: string;
}

export interface Account {
  id: string;
  user_id: string;
  name: string;
  kind: AccountKind;
  opening_balance_cents: number;
  credit_limit_cents: number | null;
  color: string;
  archived: boolean;
  sort_order: number;
}

/** From the account_balances view — balance is derived, never stored. */
export interface AccountBalance {
  account_id: string;
  user_id: string;
  name: string;
  kind: AccountKind;
  class: 'asset' | 'liability';
  color: string;
  archived: boolean;
  credit_limit_cents: number | null;
  opening_balance_cents: number;
  /**
   * The number shown everywhere: the bank's reported balance when the account
   * is synced, otherwise derived from confirmed transactions. An authoritative
   * source beats a knowingly-incomplete ledger.
   */
  balance_cents: number;
  /** Derived from confirmed transactions. Kept for cross-checking. */
  ledger_balance_cents: number;
  reported_balance_cents: number | null;
  reported_at: string | null;
  is_synced: boolean;
  /** Where balance_cents came from: 'bank', 'you', or 'ledger'. */
  balance_source: 'bank' | 'you' | 'ledger';
  /** bank − ledger. Non-zero means missing or unconfirmed transactions. */
  drift_cents: number;
  /** What it would be if everything pending were approved. */
  projected_balance_cents: number;
  unconfirmed_cents: number;
  unconfirmed_count: number;
}

/** From the pending_summary view — drives the "N items waiting" line. */
export interface PendingSummary {
  user_id: string;
  pending_count: number;
  pending_spending_cents: number;
  pending_income_cents: number;
  pending_net_cents: number;
  pending_imported_count: number;
  pending_derived_count: number;
  oldest_pending_on: string | null;
}

export interface Category {
  id: string;
  user_id: string;
  name: string;
  kind: CategoryKind;
  color: string;
  icon: string | null;
  archived: boolean;
  sort_order: number;
}

export interface Transaction {
  id: string;
  user_id: string;
  account_id: string;
  category_id: string | null;
  type: TransactionType;
  /** Signed: positive into the account, negative out. */
  amount_cents: number;
  occurred_on: string; // YYYY-MM-DD
  description: string | null;
  notes: string | null;
  transfer_group_id: string | null;
  reconciliation_id: string | null;
  recurring_rule_id: string | null;
  created_at: string;

  /**
   * Who created this row. Permanent — confirming never clears it, so you can
   * always tell later what you typed from what the app assumed.
   *   manual   — you entered it
   *   imported — a bank reported it
   *   derived  — the app inferred it (transfer counterpart, recurring post)
   */
  source: 'manual' | 'imported' | 'derived';
  sync_account_id: string | null;
  /** The provider's transaction id — the dedupe key. */
  external_id: string | null;
  /** Provider still calls it pending; amount and date may still change. */
  is_pending: boolean;
  /**
   * Null until confirmed. Nothing counts toward balances, budgets, or net
   * worth while this is null (docs/SPEC.md §2 decision 15). Manual entry sets
   * it automatically — typing a transaction is the confirmation.
   */
  confirmed_at: string | null;
}

/** From the budget_status view — spent/remaining are derived. */
export interface BudgetStatus {
  period_id: string;
  user_id: string;
  year: number;
  month: number;
  category_id: string;
  category_name: string;
  color: string;
  allocated_cents: number;
  /** Positive number representing money spent. */
  spent_cents: number;
  remaining_cents: number;
  transaction_count: number;
}

export interface BudgetPeriod {
  id: string;
  user_id: string;
  year: number;
  month: number;
  notes: string | null;
}

export interface MerchantRule {
  id: string;
  user_id: string;
  match_text: string;
  category_id: string;
  account_id: string | null;
  hit_count: number;
}
