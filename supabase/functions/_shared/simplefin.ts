/**
 * Pure SimpleFIN helpers — no Deno or network imports, so these can be unit
 * tested under plain Node. The Edge Function handler does I/O; this file does
 * the thinking.
 *
 * SimpleFIN protocol: https://www.simplefin.org/protocol.html
 */

export interface SimpleFinTransaction {
  id: string;
  posted: number;          // unix seconds
  amount: string;          // decimal string, negative = money out
  description?: string;
  payee?: string;
  memo?: string;
  pending?: boolean;
  transacted_at?: number;
}

export interface SimpleFinAccount {
  id: string;
  name?: string;
  currency?: string;
  balance?: string;
  'balance-date'?: number;
  org?: { name?: string; domain?: string };
  transactions?: SimpleFinTransaction[];
}

export interface SimpleFinResponse {
  errors?: string[];
  accounts?: SimpleFinAccount[];
}

/**
 * Decimal string → integer cents, without ever touching a float.
 * "-24.62" → -2462. See docs/SPEC.md §2 decision 5 for why this matters.
 */
export function amountToCents(amount: string): number | null {
  const trimmed = String(amount ?? '').trim();
  if (!/^-?\d+(\.\d+)?$/.test(trimmed)) return null;

  const negative = trimmed.startsWith('-');
  const [whole = '0', frac = ''] = trimmed.replace('-', '').split('.');

  // SimpleFIN sends 2 decimals, but the spec doesn't guarantee it.
  const cents = frac.length > 2 ? frac.slice(0, 2) : frac.padEnd(2, '0');
  const value = Number(whole) * 100 + Number(cents);
  if (!Number.isSafeInteger(value)) return null;

  return negative ? -value : value;
}

/**
 * A setup token is base64 of a claim URL. It is exchanged exactly once (POST)
 * for a long-lived access URL, and is useless afterward.
 */
export function decodeSetupToken(setupToken: string): string {
  const cleaned = setupToken.trim();
  if (!cleaned) throw new Error('Setup token is empty.');

  let decoded: string;
  try {
    decoded = atob(cleaned);
  } catch {
    throw new Error('That does not look like a SimpleFIN setup token.');
  }

  if (!/^https:\/\//i.test(decoded)) {
    throw new Error('Setup token did not decode to an https URL.');
  }
  return decoded;
}

/** Unix seconds → YYYY-MM-DD in UTC. */
export function toDateString(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toISOString().slice(0, 10);
}

/** Best human-readable label SimpleFIN gives us, in preference order. */
export function transactionLabel(t: SimpleFinTransaction): string {
  return (t.payee || t.description || t.memo || 'Imported transaction').trim();
}

export interface MappedTransaction {
  external_id: string;
  type: 'expense' | 'income';
  amount_cents: number;
  occurred_on: string;
  description: string;
  is_pending: boolean;
}

/**
 * Provider transaction → our row shape.
 *
 * Sign convention lines up directly: SimpleFIN's negative means money left the
 * account, which is exactly our expense. Returns null for anything unparseable
 * rather than importing a wrong number — a missing transaction is recoverable,
 * a wrong one silently corrupts the ledger.
 */
export function mapTransaction(t: SimpleFinTransaction): MappedTransaction | null {
  if (!t?.id) return null;

  const cents = amountToCents(t.amount);
  if (cents === null || cents === 0) return null;

  const posted = t.posted ?? t.transacted_at;
  if (!posted || !Number.isFinite(posted)) return null;

  return {
    external_id: String(t.id),
    type: cents < 0 ? 'expense' : 'income',
    amount_cents: cents,
    occurred_on: toDateString(posted),
    description: transactionLabel(t),
    is_pending: t.pending === true,
  };
}

/**
 * Normalized merchant key, matching normalizeMerchant() in src/lib/db.ts so
 * rules learned from manual entry also apply to imported transactions.
 */
export function normalizeMerchant(description: string): string {
  return description.toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
}

export interface MerchantRuleLike {
  /** null means "anything in this account" — the account is the whole rule. */
  match_text: string | null;
  category_id: string | null;
  /** null (or absent) means the rule applies in any account. */
  account_id?: string | null;
  /** null (or absent) matches money moving either way. */
  direction?: 'inflow' | 'outflow' | null;
  transaction_type?: 'expense' | 'income' | 'adjustment' | null;
}

/**
 * Finds the rule that should apply to an imported transaction, or null.
 *
 * Returns the whole rule, not just its category: a rule also carries the
 * transaction *type*, and looking that up separately by category is wrong when
 * two rules share a category.
 *
 * Precedence, most specific first:
 *   1. Text AND account — the narrowest claim anyone can make.
 *   2. Text alone. A named merchant is a statement about *this* transaction.
 *   3. Account alone — a blanket "anything landing here is X". Deliberately
 *      last: it is a default for the account, so a rule naming the merchant
 *      should still win. A blanket rule quietly overriding a specific one is
 *      the kind of surprise that makes people stop trusting rules.
 *
 * Within a tier, longer match text wins ("costco gas" over "costco"), and an
 * exact match beats a containment match.
 */
export function matchRule(
  rules: MerchantRuleLike[],
  description: string,
  accountId?: string | null,
  amountCents?: number,
): MerchantRuleLike | null {
  const key = normalizeMerchant(description);

  const eligible = rules.filter((r) => {
    // A rule bound to another account must never fire here.
    if (r.account_id != null && r.account_id !== accountId) return false;

    // "Goes TO this account" must not capture money coming out of it.
    if (r.direction && amountCents !== undefined) {
      const moving = amountCents > 0 ? 'inflow' : 'outflow';
      if (r.direction !== moving) return false;
    }

    if (r.match_text == null) {
      // An account-only rule needs an account to be about.
      return r.account_id != null;
    }
    if (key.length < 3 || r.match_text.length < 3) return false;
    return r.match_text === key || key.includes(r.match_text);
  });

  if (eligible.length === 0) return null;

  const tier = (r: MerchantRuleLike) =>
    r.match_text != null && r.account_id != null ? 3
    : r.match_text != null ? 2
    : 1;

  return eligible.reduce((best, r) => {
    if (tier(r) !== tier(best)) return tier(r) > tier(best) ? r : best;
    const len = (x: MerchantRuleLike) => x.match_text?.length ?? 0;
    if (len(r) !== len(best)) return len(r) > len(best) ? r : best;
    return r.match_text === key && best.match_text !== key ? r : best;
  });
}

/** Finds a learned category for an imported description, or null. */
export function matchCategory(
  rules: MerchantRuleLike[], description: string,
  accountId?: string | null, amountCents?: number,
): string | null {
  return matchRule(rules, description, accountId, amountCents)?.category_id ?? null;
}
