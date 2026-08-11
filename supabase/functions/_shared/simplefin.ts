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
  match_text: string;
  category_id: string | null;
  /** null (or absent) means the rule applies in any account. */
  account_id?: string | null;
  transaction_type?: 'expense' | 'income' | 'adjustment' | null;
}

/**
 * Finds the rule that should apply to an imported description, or null.
 *
 * Returns the whole rule, not just its category: a rule also carries the
 * transaction *type*, and looking that up separately by category is wrong when
 * two rules share a category.
 *
 * Precedence, in order:
 *   1. An account-scoped rule beats a general one. "Deposit" in SoFi is
 *      reliably a paycheck; the same word in BMO could be anything.
 *   2. Longer match text beats shorter — "costco gas" over "costco".
 *   3. An exact match beats a containment match.
 */
export function matchRule(
  rules: MerchantRuleLike[], description: string, accountId?: string | null,
): MerchantRuleLike | null {
  const key = normalizeMerchant(description);
  if (key.length < 3) return null;

  // A rule bound to another account must never fire here.
  const eligible = rules.filter(
    (r) => r.account_id == null || r.account_id === accountId,
  );

  const scoped = (r: MerchantRuleLike) => (r.account_id == null ? 0 : 1);

  const candidates = eligible
    .filter((r) => r.match_text.length >= 3
      && (r.match_text === key || key.includes(r.match_text)))
    .sort((a, b) =>
      scoped(b) - scoped(a)
      || b.match_text.length - a.match_text.length
      || Number(b.match_text === key) - Number(a.match_text === key));

  return candidates[0] ?? null;
}

/** Finds a learned category for an imported description, or null. */
export function matchCategory(
  rules: MerchantRuleLike[], description: string, accountId?: string | null,
): string | null {
  return matchRule(rules, description, accountId)?.category_id ?? null;
}
