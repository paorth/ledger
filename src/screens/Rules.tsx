import { useState } from 'react';
import { getAccounts, getCategories } from '../lib/db';
import { navigate } from '../lib/router';
import { applyRuleToExisting, deleteRule, getRules, saveRule, type TransactionRule } from '../lib/rules';
import { useAsync } from '../lib/useAsync';
import type { Account, Category } from '../lib/types';

interface Props { userId: string; version: number; onChanged: () => void }

const TYPE_LABEL: Record<string, string> = {
  expense: 'Expense',
  income: 'Income',
  adjustment: 'Payment / transfer',
};

/**
 * Standing rules: "anything called X is always Y."
 *
 * Two kinds live here. Ones stated outright (flagged from a transaction) and
 * ones the app picked up from manual entries. Explicit ones sort first and are
 * marked, because those are the ones worth trusting and maintaining.
 */
export default function Rules({ userId, version, onChanged }: Props) {
  const [localVersion, setLocalVersion] = useState(0);
  const [editing, setEditing] = useState<TransactionRule | 'new' | null>(null);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const state = useAsync(async () => {
    const [rules, categories, accounts] = await Promise.all([
      getRules(), getCategories(), getAccounts(),
    ]);
    return { rules, categories, accounts };
  }, [userId, version, localVersion]);

  const reload = () => { setLocalVersion((v) => v + 1); onChanged(); };

  if (state.loading) return <div className="screen"><div className="spinner" /></div>;
  if (state.error) return <div className="screen"><div className="banner error">{state.error}</div></div>;

  const { rules, categories, accounts } = state.data!;
  const named = (id: string | null) => categories.find((c) => c.id === id)?.name ?? null;
  const accountName = (id: string | null) => accounts.find((a) => a.id === id)?.name ?? null;

  return (
    <div className="screen">
      <div className="screen-head">
        <div>
          <span className="eyebrow">Automatic</span>
          <h1>Rules</h1>
        </div>
        <button className="btn btn-ghost btn-sm" onClick={() => navigate('settings')}>Done</button>
      </div>

      {error && <div className="banner error">{error}</div>}
      {message && <div className="banner ok">{message}</div>}

      <button className="btn" onClick={() => setEditing('new')}>Add rule</button>

      <div className="card">
        {rules.length === 0 ? (
          <p className="empty">
            No rules yet. Open a transaction and tick “Always do this for
            transactions like this” to make one.
          </p>
        ) : rules.map((r) => (
          <div className="row row-tappable" key={r.id}
               role="button" tabIndex={0}
               onClick={() => setEditing(r)}
               onKeyDown={(e) => { if (e.key === 'Enter') setEditing(r); }}>
            <div className="grow">
              <div className="title truncate">
                “{r.match_text}”
                {!r.is_explicit && (
                  <span style={{ color: 'var(--faint)', fontSize: '0.7rem', marginLeft: '0.4rem' }}>
                    learned
                  </span>
                )}
              </div>
              <div className="sub truncate">
                → {TYPE_LABEL[r.transaction_type ?? 'expense']}
                {named(r.category_id) && ` · ${named(r.category_id)}`}
                {r.account_id && ` · in ${accountName(r.account_id) ?? 'one account'}`}
                {r.hit_count > 1 && ` · used ${r.hit_count}×`}
              </div>
            </div>
            <span style={{ color: 'var(--faint)' }} aria-hidden="true">›</span>
          </div>
        ))}
      </div>

      <p style={{ color: 'var(--faint)', fontSize: '0.74rem', textAlign: 'center' }}>
        Rules run on every import. Anything they classify still waits for your
        confirmation — they save the typing, not the checking.
      </p>

      {editing && (
        <RuleSheet
          userId={userId}
          rule={editing === 'new' ? null : editing}
          categories={categories}
          accounts={accounts}
          onSaved={(applied) => {
            setEditing(null);
            setMessage(applied > 0
              ? `Rule saved · applied to ${applied} waiting transaction${applied === 1 ? '' : 's'}.`
              : 'Rule saved.');
            reload();
          }}
          onDeleted={() => { setEditing(null); setMessage('Rule removed.'); reload(); }}
          onCancel={() => setEditing(null)}
          onError={setError}
        />
      )}
    </div>
  );
}

function RuleSheet({ userId, rule, categories, accounts, onSaved, onDeleted, onCancel, onError }: {
  userId: string;
  rule: TransactionRule | null;
  categories: Category[];
  accounts: Account[];
  onSaved: (applied: number) => void;
  onDeleted: () => void;
  onCancel: () => void;
  onError: (m: string) => void;
}) {
  const [matchText, setMatchText] = useState(rule?.match_text ?? '');
  const [type, setType] = useState<'expense' | 'income' | 'adjustment'>(
    rule?.transaction_type ?? 'expense');
  const [categoryId, setCategoryId] = useState(rule?.category_id ?? '');
  // '' means every account. The same words can mean different things per
  // account, so a rule can be pinned to one.
  const [accountId, setAccountId] = useState(rule?.account_id ?? '');
  const [busy, setBusy] = useState(false);

  const needsCategory = type !== 'adjustment';
  const options = categories.filter((c) => (type === 'income') === (c.kind === 'income'));
  const valid = matchText.trim().length >= 3 && (!needsCategory || categoryId);

  async function save() {
    if (!valid) return;
    setBusy(true);
    try {
      await saveRule(userId, {
        matchText,
        type,
        categoryId: needsCategory ? categoryId : null,
        accountId: accountId || null,
      });
      const applied = await applyRuleToExisting(
        matchText, type, needsCategory ? categoryId : null, accountId || null);
      onSaved(applied);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Could not save the rule.');
      setBusy(false);
    }
  }

  return (
    <div className="sheet-backdrop" onClick={onCancel}>
      <div className="sheet" onClick={(e) => e.stopPropagation()}>
        <div className="sheet-grip" aria-hidden="true" />
        <div className="card-head"><h2>{rule ? 'Edit rule' : 'New rule'}</h2></div>

        <div className="field" style={{ marginBottom: '0.85rem' }}>
          <label htmlFor="rule-text">When the description contains</label>
          <input id="rule-text" value={matchText} autoFocus autoComplete="off"
                 onChange={(e) => setMatchText(e.target.value)}
                 placeholder="paycheck from job" />
          <span style={{ fontSize: '0.72rem', color: 'var(--faint)' }}>
            Keep it short and distinctive. Store numbers, cities and card digits
            change month to month — “lima coffee” beats “SQ *LIMA COFFEE #14 FORT COLLINS”.
          </span>
        </div>

        <div className="field" style={{ marginBottom: '0.85rem' }}>
          <span className="label">Treat it as</span>
          <div className="seg">
            <button type="button" className={type === 'expense' ? 'active' : ''}
                    onClick={() => { setType('expense'); setCategoryId(''); }}>Expense</button>
            <button type="button" className={type === 'income' ? 'active' : ''}
                    onClick={() => { setType('income'); setCategoryId(''); }}>Income</button>
            <button type="button" className={type === 'adjustment' ? 'active' : ''}
                    onClick={() => setType('adjustment')}>Payment</button>
          </div>
          {type === 'adjustment' && (
            <span style={{ fontSize: '0.72rem', color: 'var(--faint)' }}>
              Moves the balance without counting as income or spending — right for
              card payments and transfers between your own accounts.
            </span>
          )}
        </div>

        {needsCategory && (
          <div className="field" style={{ marginBottom: '1rem' }}>
            <label htmlFor="rule-category">Category</label>
            <select id="rule-category" value={categoryId}
                    onChange={(e) => setCategoryId(e.target.value)}>
              <option value="">Choose…</option>
              {options.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </div>
        )}

        <div className="field" style={{ marginBottom: '1rem' }}>
          <label htmlFor="rule-account">Where it applies</label>
          <select id="rule-account" value={accountId}
                  onChange={(e) => setAccountId(e.target.value)}>
            <option value="">Any account</option>
            {accounts.map((a) => <option key={a.id} value={a.id}>Only in {a.name}</option>)}
          </select>
          <span style={{ fontSize: '0.72rem', color: 'var(--faint)' }}>
            Pin it to one account when the same wording means different things
            elsewhere — “Deposit” in SoFi might always be your paycheck, while in
            checking it could be anything.
          </span>
        </div>

        <button className="btn" onClick={save} disabled={!valid || busy}>
          {busy ? 'Saving…' : 'Save rule'}
        </button>
        <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.6rem' }}>
          <button className="btn btn-ghost" onClick={onCancel} disabled={busy}>Cancel</button>
          {rule && (
            <button className="btn btn-ghost" disabled={busy} onClick={async () => {
              setBusy(true);
              try { await deleteRule(rule.id); onDeleted(); }
              catch (err) { onError(err instanceof Error ? err.message : 'Could not remove.'); setBusy(false); }
            }}>
              Remove
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
