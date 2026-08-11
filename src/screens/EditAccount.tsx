import { useState, type FormEvent } from 'react';
import { archiveAccount, createAccount, updateAccount, type AccountInput } from '../lib/db';
import { centsToInput, parseCents } from '../lib/money';
import type { Account, AccountKind } from '../lib/types';

interface Props {
  userId: string;
  /** Null when adding a new account. */
  account: Account | null;
  onSaved: () => void;
  onCancel: () => void;
}

const KINDS: { value: AccountKind; label: string; hint: string }[] = [
  { value: 'checking',    label: 'Checking',    hint: 'Day-to-day spending account' },
  { value: 'savings',     label: 'Savings',     hint: 'Where money sits and earns' },
  { value: 'cash',        label: 'Cash',        hint: 'Wallet, tips, cash on hand' },
  { value: 'credit_card', label: 'Credit card', hint: 'A balance you owe' },
  { value: 'investment',  label: 'Investment',  hint: 'Brokerage, retirement' },
  { value: 'loan',        label: 'Loan',        hint: 'Car, student, personal' },
];

const COLORS = ['#2563eb', '#7c3aed', '#d97706', '#dc2626', '#0f9d76', '#0ea5e9', '#e0a34a', '#64748b'];

export default function EditAccount({ userId, account, onSaved, onCancel }: Props) {
  const [name, setName] = useState(account?.name ?? '');
  const [kind, setKind] = useState<AccountKind>(account?.kind ?? 'checking');
  const [opening, setOpening] = useState(
    account ? centsToInput(account.opening_balance_cents) : '0.00');
  const [limit, setLimit] = useState(
    account?.credit_limit_cents != null ? centsToInput(account.credit_limit_cents) : '');
  const [color, setColor] = useState(account?.color ?? COLORS[0]!);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const isLiability = kind === 'credit_card' || kind === 'loan';
  const openingCents = parseCents(opening);
  const valid = name.trim().length > 0 && openingCents !== null;

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!valid || openingCents === null) return;
    setBusy(true); setError('');

    const input: AccountInput = {
      name,
      kind,
      openingBalanceCents: openingCents,
      creditLimitCents: isLiability ? parseCents(limit) : null,
      color,
    };

    try {
      if (account) await updateAccount(account.id, input);
      else await createAccount(userId, input);
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save.');
    } finally {
      setBusy(false);
    }
  }

  async function onArchive() {
    if (!account) return;
    if (!confirm(
      `Hide "${account.name}"?\n\nIts transaction history is kept — the account just stops appearing.`
    )) return;
    setBusy(true);
    try {
      await archiveAccount(account.id);
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not archive.');
      setBusy(false);
    }
  }

  return (
    <div className="sheet-backdrop" onClick={onCancel}>
      <form className="sheet" onClick={(e) => e.stopPropagation()} onSubmit={onSubmit}>
        <div className="sheet-grip" aria-hidden="true" />
        <div className="card-head">
          <h2>{account ? 'Edit account' : 'Add account'}</h2>
        </div>

        <div className="field" style={{ marginBottom: '0.85rem' }}>
          <label htmlFor="acct-name">Name</label>
          <input id="acct-name" value={name} onChange={(e) => setName(e.target.value)}
                 placeholder="BMO Checking" autoFocus autoComplete="off" />
        </div>

        <div className="field" style={{ marginBottom: '0.85rem' }}>
          <span className="label">Type</span>
          <div className="chips">
            {KINDS.map((k) => (
              <button key={k.value} type="button"
                      className={`chip ${kind === k.value ? 'active' : ''}`}
                      onClick={() => setKind(k.value)} title={k.hint}>
                {k.label}
              </button>
            ))}
          </div>
          <span style={{ fontSize: '0.72rem', color: 'var(--faint)', marginTop: '0.3rem' }}>
            {KINDS.find((k) => k.value === kind)?.hint}
            {isLiability && ' — counts against your net worth'}
          </span>
        </div>

        <div className={isLiability ? 'grid-2' : ''} style={{ marginBottom: '0.85rem' }}>
          <div className="field">
            <label htmlFor="acct-opening">
              {isLiability ? 'Current balance owed' : 'Current balance'}
            </label>
            <input id="acct-opening" className="mono" value={opening} inputMode="decimal"
                   onChange={(e) => setOpening(e.target.value)} />
            <span style={{ fontSize: '0.7rem', color: 'var(--faint)' }}>
              {isLiability
                ? 'Enter as a negative number, e.g. -363.81'
                : "What's in it right now"}
            </span>
          </div>
          {isLiability && (
            <div className="field">
              <label htmlFor="acct-limit">Credit limit</label>
              <input id="acct-limit" className="mono" value={limit} inputMode="decimal"
                     onChange={(e) => setLimit(e.target.value)} placeholder="optional" />
              <span style={{ fontSize: '0.7rem', color: 'var(--faint)' }}>
                Shows available credit
              </span>
            </div>
          )}
        </div>

        <div className="field" style={{ marginBottom: '1rem' }}>
          <span className="label">Colour</span>
          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
            {COLORS.map((c) => (
              <button key={c} type="button" onClick={() => setColor(c)}
                      aria-label={`Colour ${c}`}
                      style={{
                        width: 30, height: 30, borderRadius: '50%', background: c,
                        border: color === c ? '2px solid var(--text)' : '2px solid transparent',
                        cursor: 'pointer', padding: 0,
                      }} />
            ))}
          </div>
        </div>

        {error && <div className="banner error" style={{ marginBottom: '0.85rem' }}>{error}</div>}

        <button className="btn" type="submit" disabled={!valid || busy}>
          {busy ? 'Saving…' : account ? 'Save changes' : 'Add account'}
        </button>
        <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.6rem' }}>
          <button type="button" className="btn btn-ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          {account && (
            <button type="button" className="btn btn-ghost" onClick={onArchive} disabled={busy}>
              Hide account
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
