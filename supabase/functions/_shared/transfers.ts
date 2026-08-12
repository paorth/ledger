/**
 * Transfer rules — "every payment to the Discover card comes out of BMO
 * checking."
 *
 * A card payment arrives from the bank as money *into* the card. Left alone the
 * importer calls it an adjustment, which is honest but useless: the money
 * really moved between two accounts the user owns, and the matching withdrawal
 * on the other side is a separate row that also looks like an adjustment.
 *
 * A transfer rule turns that pair into what it actually is — two rows sharing a
 * `transfer_group_id`, no category, never counted as spending or income.
 *
 * Two situations, deliberately handled differently:
 *
 *   The other account is ALSO synced — the bank will report that side itself.
 *   Inventing a counterpart would double-count it, so we look for the real one
 *   and pair with it.
 *
 *   The other account is NOT synced (BMO, in Parker's case, since MX dropped
 *   support) — nothing will ever report that side, so the app creates it,
 *   marked `derived` and unconfirmed like anything else the app invents.
 */

export interface TransferRuleLike {
  id: string;
  trigger_account_id: string;
  trigger_direction: 'inflow' | 'outflow';
  counterpart_account_id: string;
  match_text: string | null;
  min_amount_cents: number;
}

export interface TxLike {
  id?: string;
  account_id: string;
  amount_cents: number;
  occurred_on: string;
  description: string | null;
  transfer_group_id?: string | null;
}

/** Days either side to look for the matching half. */
export const PAIR_WINDOW_DAYS = 5;

function daysApart(a: string, b: string): number {
  const ms = Math.abs(new Date(a + 'T00:00:00Z').getTime()
                    - new Date(b + 'T00:00:00Z').getTime());
  return ms / 86_400_000;
}

/**
 * The rule that applies to a transaction, or null.
 *
 * Where several match, the most specific wins: a rule naming text beats a
 * blanket one, and among those the longer text. A blanket "any inflow on this
 * card is a payment" is a reasonable rule to write, but it should never
 * override one the user wrote about a particular description.
 */
export function matchTransferRule(
  rules: TransferRuleLike[], tx: TxLike,
): TransferRuleLike | null {
  const description = (tx.description ?? '').toLowerCase();

  const hits = rules.filter((r) => {
    if (r.trigger_account_id !== tx.account_id) return false;

    const direction = tx.amount_cents > 0 ? 'inflow' : 'outflow';
    if (r.trigger_direction !== direction) return false;

    // Guards against a $2 refund being reclassified as a card payment.
    if (Math.abs(tx.amount_cents) < r.min_amount_cents) return false;

    if (r.match_text) {
      return description.includes(r.match_text.toLowerCase());
    }
    return true;
  });

  if (hits.length === 0) return null;

  return hits.reduce((best, r) => {
    const weight = (x: TransferRuleLike) => (x.match_text ? x.match_text.length : 0);
    return weight(r) > weight(best) ? r : best;
  });
}

/**
 * The real other half, among transactions already on the counterpart account.
 *
 * Requires the exact opposite amount — a transfer moves one sum, and matching
 * on "close enough" would eventually pair two unrelated payments. The date can
 * differ because the two banks post on their own schedules; closest date wins.
 * Rows already in a transfer group are off-limits.
 */
export function findCounterpart(
  candidates: TxLike[], tx: TxLike, rule: TransferRuleLike,
): TxLike | null {
  const wanted = -tx.amount_cents;

  const viable = candidates.filter((c) =>
    c.account_id === rule.counterpart_account_id
    && c.amount_cents === wanted
    && !c.transfer_group_id
    && c.id !== tx.id
    && daysApart(c.occurred_on, tx.occurred_on) <= PAIR_WINDOW_DAYS);

  if (viable.length === 0) return null;

  return viable.reduce((best, c) =>
    daysApart(c.occurred_on, tx.occurred_on) < daysApart(best.occurred_on, tx.occurred_on)
      ? c : best);
}

/** What the sync should do about one transaction, given the rules. */
export type TransferPlan =
  | { action: 'none' }
  | { action: 'pair'; rule: TransferRuleLike; counterpartId: string }
  | { action: 'create'; rule: TransferRuleLike };

export function planTransfer(
  rules: TransferRuleLike[],
  tx: TxLike,
  candidates: TxLike[],
  counterpartIsSynced: (accountId: string) => boolean,
): TransferPlan {
  // Never re-process a row already part of a transfer.
  if (tx.transfer_group_id) return { action: 'none' };

  const rule = matchTransferRule(rules, tx);
  if (!rule) return { action: 'none' };

  const partner = findCounterpart(candidates, tx, rule);
  if (partner?.id) return { action: 'pair', rule, counterpartId: partner.id };

  // A synced account will report its own side eventually; inventing one now
  // would double-count. Leave it for a later run to pair.
  if (counterpartIsSynced(rule.counterpart_account_id)) return { action: 'none' };

  return { action: 'create', rule };
}
