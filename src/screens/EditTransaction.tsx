import { useState, type FormEvent } from 'react';
import { deleteTransaction, updateTransaction } from '../lib/db';
import { centsToInput, formatCents, parseCents } from '../lib/money';
import { applyRuleToExisting, saveRule } from '../lib/rules';
import type { Account, Category, Transaction, TransactionType } from '../lib/types';

interface Props {
  userId: string;
  transaction: Transaction;
  accounts: Account[];
  categories: Category[];
  onSaved: () => void;
  onCancel: () => void;
}

/**
 * Edit one transaction. Opens over the ledger rather than as its own route so
 * closing returns you to exactly the list position you were at.
 */
export default function EditTransaction({
  userId, transaction: t, accounts, categories, onSaved, onCancel,
}: Props) {
  const [amount, setAmount] = useState(centsToInput(Math.abs(t.amount_cents)));
  const [categoryId, setCategoryId] = useState(t.category_id ?? '');
  const [accountId, setAccountId] = useState(t.account_id);
  const [occurredOn, setOccurredOn] = useState(t.occurred_on);
  const [description, setDescription] = useState(t.description ?? '');
  const [notes, setNotes] = useState(t.notes ?? '');
  const [type, setType] = useState<TransactionType>(t.type);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [makeRule, setMakeRule] = useState(false);
  // Bank descriptions carry store numbers and cities; the rule matches on a
  // shortened stem so next month's "SQ *LIMA COFFEE #14" still hits.
  const [ruleText, setRuleText] = useState(
    (t.description ?? '').split(/\s+/).slice(0, 3).join(' '));
  // Defaults to this account. The same words can mean different things
  // elsewhere — "Deposit" in SoFi is a paycheck, in BMO it's anyone's guess.
  const [ruleScope, setRuleScope] = useState<'account' | 'any'>('account');

  // Transfers and adjustments have no category by design — the database
  // rejects one, so the picker is hidden rather than shown and ignored.
  const categorized = type === 'expense' || type === 'income';
  const options = categories.filter((c) => (type === 'income') === (c.kind === 'income'));

  // Imported money-in defaults to an adjustment rather than income, so this is
  // where a real paycheck gets promoted. Once confirmed as income, the merchant
  // rule learned from it classifies the next one automatically.
  const canReclassify = t.type !== 'transfer' && t.amount_cents > 0;

  const cents = parseCents(amount);
  const valid = cents !== null && cents !== 0 && accountId && (!categorized || categoryId);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!valid || cents === null) return;
    setBusy(true); setError('');
    try {
      await updateTransaction(t.id, t.type, {
        accountId,
        type,
        categoryId: categorized ? categoryId : null,
        amountCents: cents,
        occurredOn,
        description,
        notes,
      });
      if (makeRule && ruleText.trim().length >= 3) {
        const scopeId = ruleScope === 'account' ? accountId : null;
        await saveRule(userId, {
          matchText: ruleText,
          type: type as 'expense' | 'income' | 'adjustment',
          categoryId: categorized ? categoryId : null,
          accountId: scopeId,
        });
        // Apply it to anything else already waiting, so flagging something
        // fixes the queue in front of you rather than only future imports.
        await applyRuleToExisting(
          ruleText,
          type as 'expense' | 'income' | 'adjustment',
          categorized ? categoryId : null,
          scopeId,
        );
      }
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save.');
    } finally {
      setBusy(false);
    }
  }

  async function onDelete() {
    if (!confirm(`Delete this ${formatCents(t.amount_cents)} transaction?`)) return;
    setBusy(true); setError('');
    try {
      await deleteTransaction(t.id);
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete.');
      setBusy(false);
    }
  }

  return (
    <div className="sheet-backdrop" onClick={onCancel}>
      <form className="sheet" onClick={(e) => e.stopPropagation()} onSubmit={onSubmit}>
        <div className="sheet-grip" aria-hidden="true" />

        <div className="card-head">
          <h2>Edit transaction</h2>
          <span className="mono" style={{ fontSize: '0.7rem', color: 'var(--faint)' }}>
            {t.source === 'manual' ? 'entered by you'
              : t.source === 'imported' ? 'from your bank' : 'created by the app'}
          </span>
        </div>

        {t.confirmed_at === null && (
          <div className="banner info" style={{ marginBottom: '0.85rem' }}>
            <span style={{ color: 'var(--warn)', fontWeight: 700 }}>*</span>{' '}
            Not confirmed yet — this isn't counted in your balance or budget.
          </div>
        )}

        <div className="field" style={{ marginBottom: '0.85rem' }}>
          <label htmlFor="edit-amount">Amount</label>
          <input id="edit-amount" className="mono" value={amount} inputMode="decimal"
                 onChange={(e) => setAmount(e.target.value)} />
          <span style={{ fontSize: '0.72rem', color: 'var(--faint)' }}>
            {t.type === 'expense' ? 'Money out' : t.type === 'income' ? 'Money in' : t.type}
            {' '}— enter a positive number
          </span>
        </div>

        {canReclassify && (
          <div className="field" style={{ marginBottom: '0.85rem' }}>
            <span className="label">What is this?</span>
            <div className="seg">
              <button type="button" className={type === 'adjustment' ? 'active' : ''}
                      onClick={() => setType('adjustment')}>
                Payment / transfer
              </button>
              <button type="button" className={type === 'income' ? 'active' : ''}
                      onClick={() => { setType('income');
                        if (!categoryId) {
                          const first = categories.find((c) => c.kind === 'income');
                          if (first) setCategoryId(first.id);
                        } }}>
                Income
              </button>
            </div>
            <span style={{ fontSize: '0.72rem', color: 'var(--faint)' }}>
              Only mark it income if it's actual earnings — a card payment or a
              transfer between your own accounts isn't.
            </span>
          </div>
        )}

        {categorized && (
          <div className="field" style={{ marginBottom: '0.85rem' }}>
            <label htmlFor="edit-category">Category</label>
            <select id="edit-category" value={categoryId}
                    onChange={(e) => setCategoryId(e.target.value)}>
              {options.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </div>
        )}

        <div className="grid-2" style={{ marginBottom: '0.85rem' }}>
          <div className="field">
            <label htmlFor="edit-account">Account</label>
            <select id="edit-account" value={accountId}
                    onChange={(e) => setAccountId(e.target.value)}>
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          </div>
          <div className="field">
            <label htmlFor="edit-date">Date</label>
            <input id="edit-date" type="date" value={occurredOn}
                   onChange={(e) => setOccurredOn(e.target.value)} />
          </div>
        </div>

        <div className="field" style={{ marginBottom: '0.85rem' }}>
          <label htmlFor="edit-desc">Description</label>
          <input id="edit-desc" value={description} autoComplete="off"
                 onChange={(e) => setDescription(e.target.value)} />
        </div>

        <div className="field" style={{ marginBottom: '1rem' }}>
          <label htmlFor="edit-notes">Notes</label>
          <textarea id="edit-notes" rows={2} value={notes}
                    onChange={(e) => setNotes(e.target.value)} />
        </div>

        {/* Turn this one transaction into a standing rule. */}
        {t.description && type !== 'transfer' && (
          <div className="field" style={{ marginBottom: '1rem' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem',
                            textTransform: 'none', letterSpacing: 0, fontSize: '0.85rem',
                            fontWeight: 500, color: 'var(--text)', cursor: 'pointer' }}>
              <input type="checkbox" checked={makeRule} style={{ width: 'auto' }}
                     onChange={(e) => setMakeRule(e.target.checked)} />
              Always do this for transactions like this
            </label>
            {makeRule && (
              <div style={{ marginTop: '0.5rem' }}>
                <input value={ruleText} onChange={(e) => setRuleText(e.target.value)}
                       aria-label="Text to match on" placeholder="Paycheck from Job" />

                <div className="seg" style={{ marginTop: '0.5rem' }}>
                  <button type="button" className={ruleScope === 'account' ? 'active' : ''}
                          onClick={() => setRuleScope('account')}>
                    Only in {accounts.find((a) => a.id === accountId)?.name ?? 'this account'}
                  </button>
                  <button type="button" className={ruleScope === 'any' ? 'active' : ''}
                          onClick={() => setRuleScope('any')}>
                    Any account
                  </button>
                </div>

                <span style={{ fontSize: '0.72rem', color: 'var(--faint)' }}>
                  Anything containing this{' '}
                  {ruleScope === 'account'
                    ? <>in <strong>{accounts.find((a) => a.id === accountId)?.name}</strong></>
                    : 'in any account'}{' '}
                  becomes{' '}
                  <strong>
                    {type === 'income' ? 'income' : type === 'adjustment' ? 'a payment / transfer' : 'an expense'}
                    {categorized && categoryId
                      ? ` · ${categories.find((c) => c.id === categoryId)?.name}`
                      : ''}
                  </strong>{' '}
                  automatically. Keep it short — store numbers and cities change.
                </span>
              </div>
            )}
          </div>
        )}

        {error && <div className="banner error" style={{ marginBottom: '0.85rem' }}>{error}</div>}

        <button className="btn" type="submit" disabled={!valid || busy}>
          {busy ? 'Saving…' : 'Save changes'}
        </button>
        <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.6rem' }}>
          <button type="button" className="btn btn-ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button type="button" className="btn btn-ghost" onClick={onDelete} disabled={busy}
                  style={{ color: 'var(--neg)', borderColor: 'color-mix(in srgb, var(--neg) 30%, transparent)' }}>
            Delete
          </button>
        </div>
      </form>
    </div>
  );
}
