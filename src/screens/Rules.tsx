import { useState } from 'react';
import { getAccounts, getCategories } from '../lib/db';
import { navigate } from '../lib/router';
import {
  applyRuleToExisting, deleteRule, deleteTransferRule, getRules, getTransferRules,
  saveRule, saveTransferRule,
  type TransactionRule, type TransferRule,
} from '../lib/rules';
import { centsToInput, formatCents, parseCents } from '../lib/money';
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
  const [editingTransfer, setEditingTransfer] = useState<TransferRule | 'new' | null>(null);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const state = useAsync(async () => {
    const [rules, categories, accounts, transfers] = await Promise.all([
      getRules(), getCategories(), getAccounts(), getTransferRules(),
    ]);
    return { rules, categories, accounts, transfers };
  }, [userId, version, localVersion]);

  const reload = () => { setLocalVersion((v) => v + 1); onChanged(); };

  if (state.loading) return <div className="screen"><div className="spinner" /></div>;
  if (state.error) return <div className="screen"><div className="banner error">{state.error}</div></div>;

  const { rules, categories, accounts, transfers } = state.data!;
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

      <div className="screen-head" style={{ marginTop: '1.5rem' }}>
        <div>
          <span className="eyebrow">Paired</span>
          <h1 style={{ fontSize: '1.3rem' }}>Transfers</h1>
        </div>
      </div>

      <p style={{ color: 'var(--faint)', fontSize: '0.74rem', marginTop: 0 }}>
        When you pay a card, the money leaves one of your accounts and lands on
        another. Neither side is spending. Tell the app which account pays which
        card and it pairs them for you.
      </p>

      <button className="btn" onClick={() => setEditingTransfer('new')}>
        Add transfer rule
      </button>

      <div className="card">
        {transfers.length === 0 ? (
          <p className="empty">
            No transfer rules yet. A common one: “payments to my credit card come
            out of checking.”
          </p>
        ) : transfers.map((t) => (
          <div className="row row-tappable" key={t.id}
               role="button" tabIndex={0}
               onClick={() => setEditingTransfer(t)}
               onKeyDown={(e) => { if (e.key === 'Enter') setEditingTransfer(t); }}>
            <div className="grow">
              <div className="title truncate">{t.name}</div>
              <div className="sub truncate">
                {t.trigger_direction === 'inflow' ? 'Money into' : 'Money out of'}{' '}
                {accountName(t.trigger_account_id) ?? '—'}
                {' → '}{accountName(t.counterpart_account_id) ?? '—'}
                {t.match_text && ` · “${t.match_text}”`}
                {t.min_amount_cents > 0 && ` · over ${formatCents(t.min_amount_cents)}`}
              </div>
            </div>
            <span style={{ color: 'var(--faint)' }} aria-hidden="true">›</span>
          </div>
        ))}
      </div>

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

      {editingTransfer && (
        <TransferSheet
          userId={userId}
          rule={editingTransfer === 'new' ? null : editingTransfer}
          accounts={accounts}
          onSaved={() => {
            setEditingTransfer(null);
            setMessage('Transfer rule saved · it applies from the next sync.');
            reload();
          }}
          onDeleted={() => {
            setEditingTransfer(null); setMessage('Transfer rule removed.'); reload();
          }}
          onCancel={() => setEditingTransfer(null)}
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
  const [direction, setDirection] = useState<'' | 'inflow' | 'outflow'>(
    rule?.direction ?? '');
  const [type, setType] = useState<'expense' | 'income' | 'adjustment'>(
    rule?.transaction_type ?? 'expense');
  const [categoryId, setCategoryId] = useState(rule?.category_id ?? '');
  // '' means every account. The same words can mean different things per
  // account, so a rule can be pinned to one.
  const [accountId, setAccountId] = useState(rule?.account_id ?? '');
  const [busy, setBusy] = useState(false);

  const needsCategory = type !== 'adjustment';
  const options = categories.filter((c) => (type === 'income') === (c.kind === 'income'));

  // A rule needs a subject: the words, the account, or both. With neither it
  // would reclassify every transaction the user has.
  const hasText = matchText.trim().length >= 3;
  const hasAccount = Boolean(accountId);
  const valid = (hasText || hasAccount) && (!needsCategory || categoryId)
    && (matchText.trim().length === 0 || hasText);

  async function save() {
    if (!valid) return;
    setBusy(true);
    try {
      await saveRule(userId, {
        matchText: matchText.trim() || undefined,
        type,
        categoryId: needsCategory ? categoryId : null,
        accountId: accountId || null,
        direction: direction || null,
      });
      const applied = await applyRuleToExisting(
        matchText.trim() || null, type, needsCategory ? categoryId : null,
        accountId || null, direction || null);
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
          <label htmlFor="rule-text">
            When the description contains {hasAccount && <span style={{ color: 'var(--faint)', textTransform: 'none', letterSpacing: 0 }}>(optional)</span>}
          </label>
          <input id="rule-text" value={matchText} autoFocus autoComplete="off"
                 onChange={(e) => setMatchText(e.target.value)}
                 placeholder={hasAccount ? 'Leave empty for anything' : 'paycheck from job'} />
          <span style={{ fontSize: '0.72rem', color: 'var(--faint)' }}>
            {hasAccount && !hasText
              ? 'Empty means every transaction in that account matches — the account is the rule.'
              : 'Keep it short and distinctive. Store numbers, cities and card digits change '
                + 'month to month — “lima coffee” beats “SQ *LIMA COFFEE #14 FORT COLLINS”.'}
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
            checking it could be anything. With no words above, everything in the
            account matches.
          </span>
        </div>

        {hasAccount && (
          <div className="field" style={{ marginBottom: '1rem' }}>
            <span className="label">Which way is the money moving</span>
            <div className="seg">
              <button type="button" className={direction === '' ? 'active' : ''}
                      onClick={() => setDirection('')}>Either</button>
              <button type="button" className={direction === 'inflow' ? 'active' : ''}
                      onClick={() => setDirection('inflow')}>Into it</button>
              <button type="button" className={direction === 'outflow' ? 'active' : ''}
                      onClick={() => setDirection('outflow')}>Out of it</button>
            </div>
            <span style={{ fontSize: '0.72rem', color: 'var(--faint)' }}>
              “Money into my brokerage is always Investments” shouldn't also
              catch money coming back out of it.
            </span>
          </div>
        )}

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

/**
 * A transfer rule. Worded as a sentence rather than a form, because "trigger
 * direction" and "counterpart account" mean nothing to someone who just wants
 * their card payments to stop counting as income.
 */
function TransferSheet({ userId, rule, accounts, onSaved, onDeleted, onCancel, onError }: {
  userId: string;
  rule: TransferRule | null;
  accounts: Account[];
  onSaved: () => void;
  onDeleted: () => void;
  onCancel: () => void;
  onError: (m: string) => void;
}) {
  const cards = accounts.filter((a) => a.kind === 'credit_card' || a.kind === 'loan');
  const [triggerId, setTriggerId] = useState(
    rule?.trigger_account_id ?? cards[0]?.id ?? accounts[0]?.id ?? '');
  const [counterpartId, setCounterpartId] = useState(
    rule?.counterpart_account_id
    ?? accounts.find((a) => a.kind === 'checking' && a.id !== triggerId)?.id
    ?? accounts.find((a) => a.id !== triggerId)?.id ?? '');
  const [direction, setDirection] = useState<'inflow' | 'outflow'>(
    rule?.trigger_direction ?? 'inflow');
  const [matchText, setMatchText] = useState(rule?.match_text ?? '');
  const [minAmount, setMinAmount] = useState(
    rule ? centsToInput(rule.min_amount_cents) : '10.00');
  const [name, setName] = useState(rule?.name ?? '');
  const [busy, setBusy] = useState(false);

  const trigger = accounts.find((a) => a.id === triggerId);
  const counterpart = accounts.find((a) => a.id === counterpartId);
  const minCents = parseCents(minAmount) ?? 0;
  // The database rejects an account transferring to itself; catch it here so
  // the user gets a sentence rather than a constraint name.
  const sameAccount = triggerId === counterpartId;
  const valid = triggerId && counterpartId && !sameAccount && minCents >= 0;

  const suggested = trigger && counterpart
    ? `${trigger.name} paid from ${counterpart.name}` : '';

  async function save() {
    if (!valid) return;
    setBusy(true);
    try {
      await saveTransferRule(userId, {
        name: name.trim() || suggested,
        triggerAccountId: triggerId,
        triggerDirection: direction,
        counterpartAccountId: counterpartId,
        matchText: matchText || null,
        minAmountCents: minCents,
      }, rule?.id);
      onSaved();
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Could not save the rule.');
      setBusy(false);
    }
  }

  return (
    <div className="sheet-backdrop" onClick={onCancel}>
      <div className="sheet" onClick={(e) => e.stopPropagation()}>
        <div className="sheet-grip" aria-hidden="true" />
        <div className="card-head">
          <h2>{rule ? 'Edit transfer rule' : 'New transfer rule'}</h2>
        </div>

        <div className="field" style={{ marginBottom: '0.85rem' }}>
          <label htmlFor="tr-trigger">When money moves on</label>
          <select id="tr-trigger" value={triggerId}
                  onChange={(e) => setTriggerId(e.target.value)}>
            {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        </div>

        <div className="field" style={{ marginBottom: '0.85rem' }}>
          <span className="label">In which direction</span>
          <div className="seg">
            <button type="button" className={direction === 'inflow' ? 'active' : ''}
                    onClick={() => setDirection('inflow')}>
              Into it (a payment)
            </button>
            <button type="button" className={direction === 'outflow' ? 'active' : ''}
                    onClick={() => setDirection('outflow')}>
              Out of it
            </button>
          </div>
          <span style={{ fontSize: '0.72rem', color: 'var(--faint)' }}>
            Paying a credit card shows up as money arriving on the card, so
            that's “into it”.
          </span>
        </div>

        <div className="field" style={{ marginBottom: '0.85rem' }}>
          <label htmlFor="tr-counterpart">The other side is</label>
          <select id="tr-counterpart" value={counterpartId}
                  onChange={(e) => setCounterpartId(e.target.value)}>
            {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
          {sameAccount && (
            <span style={{ fontSize: '0.72rem', color: 'var(--neg)' }}>
              Pick a different account — money can't transfer to itself.
            </span>
          )}
        </div>

        <div className="grid-2" style={{ marginBottom: '0.85rem' }}>
          <div className="field">
            <label htmlFor="tr-min">Only over</label>
            <input id="tr-min" className="mono" inputMode="decimal" value={minAmount}
                   onChange={(e) => setMinAmount(e.target.value)} placeholder="10.00" />
            <span style={{ fontSize: '0.72rem', color: 'var(--faint)' }}>
              Stops a small refund being read as a payment.
            </span>
          </div>
          <div className="field">
            <label htmlFor="tr-match">Only if it says (optional)</label>
            <input id="tr-match" value={matchText} autoComplete="off"
                   onChange={(e) => setMatchText(e.target.value)} placeholder="autopay" />
          </div>
        </div>

        <div className="field" style={{ marginBottom: '1rem' }}>
          <label htmlFor="tr-name">Call it</label>
          <input id="tr-name" value={name} autoComplete="off"
                 onChange={(e) => setName(e.target.value)} placeholder={suggested} />
        </div>

        {trigger && counterpart && !sameAccount && (
          <div className="banner info" style={{ marginBottom: '0.85rem' }}>
            Money {direction === 'inflow' ? 'arriving on' : 'leaving'}{' '}
            <strong>{trigger.name}</strong>
            {minCents > 0 && <> over <strong className="mono">{formatCents(minCents)}</strong></>}
            {matchText && <> saying “{matchText}”</>}
            {' '}pairs with <strong>{counterpart.name}</strong> and counts as
            neither income nor spending.
          </div>
        )}

        <button className="btn" onClick={save} disabled={!valid || busy}>
          {busy ? 'Saving…' : 'Save transfer rule'}
        </button>
        <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.6rem' }}>
          <button className="btn btn-ghost" onClick={onCancel} disabled={busy}>Cancel</button>
          {rule && (
            <button className="btn btn-ghost" disabled={busy} onClick={async () => {
              if (!confirm(`Remove "${rule.name}"?`)) return;
              setBusy(true);
              try { await deleteTransferRule(rule.id); onDeleted(); }
              catch (err) {
                onError(err instanceof Error ? err.message : 'Could not remove.');
                setBusy(false);
              }
            }}>
              Remove
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
