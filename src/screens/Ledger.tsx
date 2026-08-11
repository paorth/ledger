import { useState } from 'react';
import { getAccounts, getCategories, getTransactions } from '../lib/db';
import { formatCents } from '../lib/money';
import { approveTransaction, getReviewCount } from '../lib/sync';
import { navigate, useRouteParam } from '../lib/router';
import { useAsync } from '../lib/useAsync';
import EditTransaction from './EditTransaction';
import type { Transaction } from '../lib/types';

interface Props { userId: string; version: number; onChanged: () => void }

export default function Ledger({ userId, version, onChanged }: Props) {
  const now = new Date();
  const [year, setYear] = useState(now.getFullYear());
  const [month, setMonth] = useState(now.getMonth() + 1);
  const [categoryId, setCategoryId] = useState('');
  const [reviewOnly, setReviewOnly] = useState(false);
  const [editing, setEditing] = useState<Transaction | null>(null);
  // Set when arriving from the account summary: #/ledger?account=<id>
  const accountFilter = useRouteParam('account');
  const unconfirmedParam = useRouteParam('unconfirmed');

  const state = useAsync(async () => {
    const [transactions, categories, accounts, reviewCount] = await Promise.all([
      getTransactions({
        year: reviewOnly ? undefined : year,
        month: reviewOnly ? undefined : month,
        categoryId: categoryId || undefined,
        accountId: accountFilter || undefined,
        unconfirmedOnly: reviewOnly || unconfirmedParam === '1' || undefined,
      }),
      getCategories(),
      getAccounts(),
      getReviewCount(),
    ]);
    return { transactions, categories, accounts, reviewCount };
  }, [userId, version, year, month, categoryId, reviewOnly, accountFilter, unconfirmedParam]);

  function shiftMonth(delta: number) {
    const d = new Date(year, month - 1 + delta, 1);
    setYear(d.getFullYear());
    setMonth(d.getMonth() + 1);
  }

  /** Clears the review flag, optionally correcting the category first. */
  async function onApprove(id: string, categoryId?: string) {
    await approveTransaction(id, categoryId);
    onChanged();
  }

  const label = new Date(year, month - 1, 1).toLocaleString('en-US', { month: 'long', year: 'numeric' });

  return (
    <div className="screen">
      <div className="screen-head">
        <div>
          <span className="eyebrow">History</span>
          <h1>Ledger</h1>
        </div>
      </div>

      {accountFilter && state.data && (
        <button className="btn btn-ghost"
                onClick={() => navigate('accounts')}
                style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
          ← {state.data.accounts.find((a) => a.id === accountFilter)?.name ?? 'Account'}
          <span style={{ color: 'var(--faint)', fontSize: '0.78rem' }}>
            · showing this account only
          </span>
        </button>
      )}

      {!reviewOnly && (
        <div className="seg">
          <button type="button" onClick={() => shiftMonth(-1)} aria-label="Previous month">‹</button>
          <button type="button" className="active" style={{ flex: 3 }}>{label}</button>
          <button type="button" onClick={() => shiftMonth(1)} aria-label="Next month">›</button>
        </div>
      )}

      {state.loading && <div className="spinner" />}
      {state.error && <div className="banner error">{state.error}</div>}

      {state.data && (() => {
        const { transactions, categories, accounts, reviewCount } = state.data;
        return (
        <>
          {(reviewCount > 0 || reviewOnly) && (
            <button
              className={`btn ${reviewOnly ? '' : 'btn-ghost'}`}
              onClick={() => setReviewOnly(!reviewOnly)}
            >
              {reviewOnly
                ? '← Back to all transactions'
                : `Review ${reviewCount} imported transaction${reviewCount === 1 ? '' : 's'}`}
            </button>
          )}

          <div className="chips">
            <button className={`chip ${categoryId === '' ? 'active' : ''}`}
                    onClick={() => setCategoryId('')}>All</button>
            {categories.map((c) => (
              <button key={c.id}
                      className={`chip ${categoryId === c.id ? 'active' : ''}`}
                      style={categoryId === c.id ? { color: c.color, borderColor: c.color } : undefined}
                      onClick={() => setCategoryId(c.id)}>
                {c.name}
              </button>
            ))}
          </div>

          <div className="card">
            {transactions.length === 0 ? (
              <p className="empty">No transactions in {label}.</p>
            ) : transactions.map((t) => {
              const category = categories.find((c) => c.id === t.category_id);
              const account = accounts.find((a) => a.id === t.account_id);
              const unconfirmed = t.confirmed_at === null;
              return (
                <div className="row" key={t.id}
                     style={unconfirmed ? { display: 'block', opacity: 0.72 } : undefined}>
                  <div className="row-tappable"
                       style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}
                       onClick={() => setEditing(t)}
                       role="button" tabIndex={0}
                       onKeyDown={(e) => { if (e.key === 'Enter') setEditing(t); }}>
                    <span className="dot" style={{ background: category?.color ?? 'var(--faint)' }} />
                    <div className="grow">
                      <div className="title truncate">
                        {t.description || (t.type === 'transfer' ? 'Transfer' : t.type === 'adjustment' ? 'Balance adjustment' : '—')}
                        {/* * = not yet confirmed, so it counts for nothing. Clears on approve. */}
                        {unconfirmed && (
                          <span style={{ color: 'var(--warn)', fontWeight: 700, marginLeft: '0.25rem' }}
                                title="Not confirmed — not counted yet">*</span>
                        )}
                        {/* Permanent: the app created this, not you. Survives confirmation. */}
                        {t.source !== 'manual' && (
                          <span style={{ marginLeft: '0.35rem', color: 'var(--faint)', fontSize: '0.7rem' }}
                                title={t.source === 'imported' ? 'Imported from your bank' : 'Created by the app'}>
                            {t.source === 'imported' ? '⇅' : '⌁'}
                          </span>
                        )}
                        {t.is_pending && (
                          <span className="sub" style={{ marginLeft: '0.4rem' }}>pending at bank</span>
                        )}
                      </div>
                      <div className="sub truncate">
                        {t.occurred_on}
                        {category && ` · ${category.name}`}
                        {/* On unconfirmed rows the account is the thing you're
                            checking against, so it gets weight rather than
                            trailing off in the same grey as everything else. */}
                        {account && (unconfirmed
                          ? <> · <span style={{ color: 'var(--text)', fontWeight: 600 }}>
                              {account.name}
                            </span></>
                          : ` · ${account.name}`)}
                      </div>
                    </div>
                    <div className={`amount mono ${t.amount_cents > 0 ? 'positive' : ''}`}>
                      {formatCents(t.amount_cents)}
                    </div>
                    <span style={{ color: 'var(--faint)', fontSize: '0.9rem' }} aria-hidden="true">›</span>
                  </div>

                  {unconfirmed && (
                    <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.5rem' }}>
                      {t.category_id && (
                        <select
                          value={t.category_id}
                          onChange={(e) => onApprove(t.id, e.target.value)}
                          aria-label="Set category and confirm"
                          style={{ flex: 1 }}
                        >
                          {categories
                            .filter((c) => (t.type === 'income') === (c.kind === 'income'))
                            .map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                        </select>
                      )}
                      <button className="btn btn-sm" style={{ flex: t.category_id ? undefined : 1 }}
                              onClick={() => onApprove(t.id)}>
                        Confirm
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <p style={{ color: 'var(--faint)', fontSize: '0.78rem', textAlign: 'center' }}>
            {transactions.length} transaction{transactions.length === 1 ? '' : 's'}
          </p>
        </>
        );
      })()}

      {editing && state.data && (
        <EditTransaction
          userId={userId}
          transaction={editing}
          accounts={state.data.accounts}
          categories={state.data.categories}
          onSaved={() => { setEditing(null); onChanged(); }}
          onCancel={() => setEditing(null)}
        />
      )}
    </div>
  );
}
