import { useEffect, useState, type FormEvent } from 'react';
import { addTransaction, getAccounts, getCategories, getMerchantRules, matchMerchant } from '../lib/db';
import { formatCents, parseCents } from '../lib/money';
import { useAsync } from '../lib/useAsync';
import type { TransactionType } from '../lib/types';

interface Props { userId: string; onSaved: () => void }

function today(): string {
  // Local date, not UTC — a 9pm purchase should not land on tomorrow.
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export default function QuickAdd({ userId, onSaved }: Props) {
  const ref = useAsync(async () => {
    const [accounts, categories, rules] = await Promise.all([
      getAccounts(), getCategories(), getMerchantRules(),
    ]);
    return { accounts, categories, rules };
  }, [userId]);

  const [type, setType] = useState<Extract<TransactionType, 'expense' | 'income'>>('expense');
  const [amount, setAmount] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [accountId, setAccountId] = useState('');
  const [description, setDescription] = useState('');
  const [occurredOn, setOccurredOn] = useState(today);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');

  // Default the account once data arrives.
  useEffect(() => {
    if (!accountId && ref.data?.accounts[0]) setAccountId(ref.data.accounts[0].id);
  }, [ref.data, accountId]);

  // Merchant memory: typing a description you've used before picks the
  // category for you. Only fills an empty selection — never overrides you.
  useEffect(() => {
    if (!ref.data || categoryId || description.trim().length < 3) return;
    const hit = matchMerchant(ref.data.rules, description);
    if (hit) {
      setCategoryId(hit.category_id);
      if (hit.account_id) setAccountId(hit.account_id);
    }
  }, [description, ref.data, categoryId]);

  if (ref.loading) return <div className="screen"><div className="spinner" /></div>;
  if (ref.error) return <div className="screen"><div className="banner error">{ref.error}</div></div>;
  if (!ref.data) return null;

  const { accounts, categories } = ref.data;
  const visibleCategories = categories.filter((c) => c.kind === type);
  const cents = parseCents(amount);
  const valid = cents !== null && cents > 0 && categoryId && accountId;

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!valid || cents === null) return;
    setBusy(true); setError(''); setSaved('');

    try {
      await addTransaction(userId, {
        accountId, categoryId, type,
        amountCents: cents,
        occurredOn,
        description,
      });
      setSaved(`${formatCents(type === 'expense' ? -cents : cents)} logged`);
      setAmount(''); setDescription(''); setCategoryId('');
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="screen" onSubmit={onSubmit}>
      <div className="screen-head">
        <div>
          <span className="eyebrow">New</span>
          <h1>Log a transaction</h1>
        </div>
      </div>

      <div className="seg rise">
        <button type="button" className={type === 'expense' ? 'active' : ''}
                onClick={() => { setType('expense'); setCategoryId(''); }}>
          Spent
        </button>
        <button type="button" className={type === 'income' ? 'active' : ''}
                onClick={() => { setType('income'); setCategoryId(''); }}>
          Received
        </button>
      </div>

      {/* The amount is the whole point of this screen — give it the room. */}
      <div className="card rise" style={{ ['--i' as string]: 1, paddingTop: '1.4rem', paddingBottom: '1.2rem' }}>
        <div className="field">
          <input
            id="amount" className="amount-input" value={amount}
            onChange={(e) => setAmount(e.target.value)}
            inputMode="decimal" placeholder="0.00" autoFocus
            aria-label="Amount"
            aria-describedby="amount-help"
            style={{ color: type === 'expense' ? 'var(--text)' : 'var(--pos)' }}
          />
          <span id="amount-help" style={{
            fontSize: '0.68rem', color: 'var(--faint)', textAlign: 'center',
            textTransform: 'uppercase', letterSpacing: '0.1em', fontWeight: 700,
            marginTop: '0.5rem',
          }}>
            {type === 'expense' ? 'money out' : 'money in'}
          </span>
        </div>
      </div>

      <div className="card">
        <div className="field" style={{ marginBottom: '0.85rem' }}>
          <label htmlFor="description">Description</label>
          <input id="description" value={description}
                 onChange={(e) => setDescription(e.target.value)}
                 placeholder="Costco run" autoComplete="off" />
        </div>

        <div className="field" style={{ marginBottom: '0.85rem' }}>
          <span className="label">Category</span>
          <div className="chips">
            {visibleCategories.map((c) => (
              <button
                key={c.id} type="button"
                className={`chip ${categoryId === c.id ? 'active' : ''}`}
                style={categoryId === c.id ? { color: c.color, borderColor: c.color } : undefined}
                onClick={() => setCategoryId(c.id)}
                aria-pressed={categoryId === c.id}
              >
                {c.name}
              </button>
            ))}
          </div>
        </div>

        <div className="grid-2">
          <div className="field">
            <label htmlFor="account">Account</label>
            <select id="account" value={accountId} onChange={(e) => setAccountId(e.target.value)}>
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          </div>
          <div className="field">
            <label htmlFor="date">Date</label>
            <input id="date" type="date" value={occurredOn}
                   onChange={(e) => setOccurredOn(e.target.value)} />
          </div>
        </div>
      </div>

      {error && <div className="banner error">{error}</div>}
      {saved && <div className="banner ok">{saved}</div>}

      <button className="btn" type="submit" disabled={!valid || busy}>
        {busy ? 'Saving…' : 'Save'}
      </button>
    </form>
  );
}
