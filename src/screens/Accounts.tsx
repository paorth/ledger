import { useState } from 'react';
import { addTransfer, getAccounts, getBalances, getMonthTrend, setAccountBalance } from '../lib/db';
import { formatCents, formatCentsCompact, parseCents } from '../lib/money';
import { navigate } from '../lib/router';
import { useAsync } from '../lib/useAsync';
import EditAccount from './EditAccount';
import SyncButton from '../components/SyncButton';
import type { Account } from '../lib/types';

interface Props { userId: string; version: number; onChanged: () => void }

function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}


/**
 * How stale a bank-reported balance is.
 *
 * "from bank" alone implies freshness it may not have — SimpleFIN pulls from
 * each bank roughly daily, and a connection can silently go days without
 * updating. Showing the age means a wrong-looking balance explains itself
 * instead of looking like an app bug.
 */
function freshness(iso: string | null): { label: string; stale: boolean } {
  if (!iso) return { label: 'from bank', stale: false };
  const hours = (Date.now() - new Date(iso).getTime()) / 3_600_000;
  if (hours < 2) return { label: 'from bank just now', stale: false };
  if (hours < 24) return { label: `from bank ${Math.round(hours)}h ago`, stale: false };
  const days = Math.round(hours / 24);
  // Past ~36 hours the bank has almost certainly moved on without us.
  return { label: `from bank ${days}d ago`, stale: hours > 36 };
}

export default function Accounts({ userId, version, onChanged }: Props) {
  const state = useAsync(async () => {
    const now = new Date();
    const [balances, accounts, monthTx] = await Promise.all([
      getBalances(),
      getAccounts(),
      getMonthTrend(now.getFullYear(), now.getMonth() + 1),
    ]);
    return { balances, accounts, monthTx };
  }, [userId, version]);

  const [reconciling, setReconciling] = useState<string | null>(null);
  const [editing, setEditing] = useState<Account | 'new' | null>(null);
  const [statement, setStatement] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  // Transfer form
  const [fromId, setFromId] = useState('');
  const [toId, setToId] = useState('');
  const [transferAmount, setTransferAmount] = useState('');

  /**
   * Records what the bank actually shows right now. Because this entry is newer
   * than the feed's last report, it takes precedence — until the feed catches
   * up and reports something newer still, at which point the bank wins again.
   */
  async function onReconcile(accountId: string) {
    const cents = parseCents(statement);
    if (cents === null) { setError('Enter the balance your bank shows.'); return; }
    setError(''); setMessage('');
    try {
      await setAccountBalance(accountId, cents);
      setMessage(`Balance set to ${formatCents(cents)}.`);
      setReconciling(null); setStatement('');
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not set the balance.');
    }
  }

  async function onTransfer() {
    const cents = parseCents(transferAmount);
    if (cents === null || cents <= 0) { setError('Enter an amount to move.'); return; }
    if (!fromId || !toId || fromId === toId) { setError('Pick two different accounts.'); return; }
    setError(''); setMessage('');
    try {
      await addTransfer(userId, fromId, toId, cents, today(), 'Transfer');
      setMessage(`Moved ${formatCents(cents)}.`);
      setTransferAmount('');
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not transfer.');
    }
  }

  if (state.loading) return <div className="screen"><div className="spinner" /></div>;
  if (state.error) return <div className="screen"><div className="banner error">{state.error}</div></div>;
  if (!state.data) return null;

  const { balances, accounts, monthTx } = state.data;

  // This month's confirmed spend per account — the figure that gives a balance
  // its meaning. Parker: "$55 on the visa this month — there's $389 owed on it."
  const spendByAccount: Record<string, number> = {};
  for (const t of monthTx) {
    if (t.type !== 'expense' || t.confirmed_at === null) continue;
    spendByAccount[t.account_id] = (spendByAccount[t.account_id] ?? 0) + Math.abs(t.amount_cents);
  }
  const cash = balances.filter((a) => a.class === 'asset')
    .reduce((sum, a) => sum + a.balance_cents, 0);
  const owed = Math.abs(balances.filter((a) => a.class === 'liability')
    .reduce((sum, a) => sum + a.balance_cents, 0));

  return (
    <div className="screen">
      <div className="screen-head">
        <div>
          <span className="eyebrow">Balances</span>
          <h1>Accounts</h1>
        </div>
      </div>

      {error && <div className="banner error">{error}</div>}
      {message && <div className="banner ok">{message}</div>}

      <SyncButton version={version} onSynced={onChanged} />

      <button className="btn btn-ghost" onClick={() => setEditing('new')}>Add account</button>

      {/* The two totals, repeated here so the summary stands on its own. */}
      <div className="card" style={{ display: 'flex', gap: '1.6rem' }}>
        <div style={{ flex: 1 }}>
          <span className="eyebrow">In accounts</span>
          <div className="mono" style={{ fontSize: '1.45rem', fontWeight: 660, letterSpacing: '-0.03em' }}>
            {formatCents(cash)}
          </div>
        </div>
        <div style={{ flex: 1, borderLeft: '1px solid var(--border)', paddingLeft: '1.6rem' }}>
          <span className="eyebrow">Owed</span>
          <div className="mono" style={{
            fontSize: '1.45rem', fontWeight: 660, letterSpacing: '-0.03em',
            color: owed > 0 ? 'var(--neg)' : 'var(--text)',
          }}>
            {formatCents(owed)}
          </div>
        </div>
      </div>

      <div className="card">
        {balances.map((a) => {
          const spent = spendByAccount[a.account_id] ?? 0;
          const isLiability = a.class === 'liability';
          const shown = isLiability ? Math.abs(a.balance_cents) : a.balance_cents;
          const available = a.credit_limit_cents !== null
            ? a.credit_limit_cents + a.balance_cents : null;
          return (
          <div className="row" key={a.account_id} style={{ display: 'block' }}>
            {/* Tapping the account opens its transactions. */}
            <div className="row-tappable"
                 style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}
                 role="button" tabIndex={0}
                 onClick={() => navigate('ledger', { account: a.account_id })}
                 onKeyDown={(e) => { if (e.key === 'Enter') navigate('ledger', { account: a.account_id }); }}>
              <span className="dot" style={{ background: a.color }} />
              <div className="grow">
                <div className="title">
                  {a.name}
                  {a.unconfirmed_count > 0 && (
                    <span style={{ color: 'var(--warn)', fontWeight: 700, marginLeft: '0.25rem' }}
                          title={`${a.unconfirmed_count} unconfirmed`}>*</span>
                  )}
                </div>
                <div className="sub truncate">
                  {spent > 0
                    ? <><span className="mono">{formatCentsCompact(spent)}</span> this month</>
                    : 'nothing this month'}
                  {/* Unconfirmed spending is deliberately excluded from the
                      month figure, so show it rather than leave a silent gap. */}
                  {a.unconfirmed_cents !== 0 && (
                    <> · <span style={{ color: 'var(--warn)' }}>
                      {formatCentsCompact(Math.abs(a.unconfirmed_cents))} unconfirmed
                    </span></>
                  )}
                  {available !== null && <> · {formatCentsCompact(available)} available</>}
                  {(a.is_synced || a.balance_source === 'you') && (() => {
                    if (a.balance_source === 'you') {
                      return <> · <span style={{ color: 'var(--accent)' }}>set by you</span></>;
                    }
                    const f = freshness(a.reported_at);
                    return <> · <span style={f.stale ? { color: 'var(--warn)' } : undefined}>
                      {f.label}{f.stale && ' ⚠'}
                    </span></>;
                  })()}
                </div>
              </div>
              <div style={{ textAlign: 'right' }}>
                <div className={`amount mono ${isLiability && shown > 0 ? 'negative' : ''}`}>
                  {formatCents(shown)}
                </div>
                <div className="sub" style={{ fontSize: '0.65rem' }}>
                  {isLiability ? 'owed' : 'balance'}
                </div>
              </div>
              <span style={{ color: 'var(--faint)' }} aria-hidden="true">›</span>
            </div>

            <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.5rem' }}>
              <button className="btn btn-ghost btn-sm"
                      onClick={() => {
                        const full = accounts.find((x) => x.id === a.account_id);
                        if (full) setEditing(full);
                      }}>
                Edit
              </button>
              <button className="btn btn-ghost btn-sm"
                      onClick={() => {
                        setReconciling(reconciling === a.account_id ? null : a.account_id);
                        setStatement(''); setError(''); setMessage('');
                      }}>
                {reconciling === a.account_id ? 'Cancel' : 'Check'}
              </button>
            </div>

            {reconciling === a.account_id && (
              <div style={{ marginTop: '0.75rem' }}>
                <div className="field">
                  <label htmlFor={`stmt-${a.account_id}`}>What does the bank actually show right now?</label>
                  <input
                    id={`stmt-${a.account_id}`} className="mono" value={statement}
                    onChange={(e) => setStatement(e.target.value)}
                    inputMode="decimal" placeholder={formatCents(a.balance_cents)} autoFocus
                  />
                </div>
                <button className="btn btn-sm" style={{ marginTop: '0.6rem', width: '100%' }}
                        onClick={() => onReconcile(a.account_id)}>
                  Use this balance
                </button>
                <p style={{ color: 'var(--faint)', fontSize: '0.74rem', marginTop: '0.5rem' }}>
                  Use this when the bank feed is behind. Your number wins until the
                  feed reports something newer, then it takes over again.
                </p>
              </div>
            )}
          </div>
          );
        })}
      </div>

      <div className="card">
        <div className="card-head"><h2>Move money</h2></div>
        <div className="grid-2" style={{ marginBottom: '0.75rem' }}>
          <div className="field">
            <label htmlFor="from">From</label>
            <select id="from" value={fromId} onChange={(e) => setFromId(e.target.value)}>
              <option value="">Choose…</option>
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          </div>
          <div className="field">
            <label htmlFor="to">To</label>
            <select id="to" value={toId} onChange={(e) => setToId(e.target.value)}>
              <option value="">Choose…</option>
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          </div>
        </div>
        <div className="field" style={{ marginBottom: '0.75rem' }}>
          <label htmlFor="xfer">Amount</label>
          <input id="xfer" className="mono" value={transferAmount}
                 onChange={(e) => setTransferAmount(e.target.value)}
                 inputMode="decimal" placeholder="0.00" />
        </div>
        <button className="btn" onClick={onTransfer}>Transfer</button>
        <p style={{ color: 'var(--faint)', fontSize: '0.74rem', marginTop: '0.6rem' }}>
          Use this to pay a credit card. Transfers never count as spending.
        </p>
      </div>

      {editing && (
        <EditAccount
          userId={userId}
          account={editing === 'new' ? null : editing}
          onSaved={() => { setEditing(null); onChanged(); }}
          onCancel={() => setEditing(null)}
        />
      )}
    </div>
  );
}
