import { useState } from 'react';
import SetPassword from './SetPassword';
import type { Session } from '@supabase/supabase-js';
import { getAccounts, getCategories, getTransactions } from '../lib/db';
import { centsToInput } from '../lib/money';
import { supabase } from '../lib/supabase';
import { navigate } from '../lib/router';

interface Props { session: Session }

/** CSV escaping: quote everything, double any embedded quotes. */
function csvCell(value: string | number | null): string {
  return `"${String(value ?? '').replace(/"/g, '""')}"`;
}

export default function Settings({ session }: Props) {
  const [busy, setBusy] = useState(false);
  const [changingPassword, setChangingPassword] = useState(false);
  const [message, setMessage] = useState('');

  /**
   * Full export. docs/SPEC.md §8 makes this a hard requirement — nobody handing
   * their finances to this app should feel locked into it.
   */
  async function exportCsv() {
    setBusy(true); setMessage('');
    try {
      const [transactions, categories, accounts] = await Promise.all([
        getTransactions({ limit: 10000 }),
        getCategories(),
        getAccounts(),
      ]);

      const header = ['Date', 'Type', 'Category', 'Account', 'Amount', 'Description', 'Notes'];
      const lines = [header.map(csvCell).join(',')];

      for (const t of transactions) {
        lines.push([
          csvCell(t.occurred_on),
          csvCell(t.type),
          csvCell(categories.find((c) => c.id === t.category_id)?.name ?? ''),
          csvCell(accounts.find((a) => a.id === t.account_id)?.name ?? ''),
          csvCell(centsToInput(t.amount_cents)),
          csvCell(t.description),
          csvCell(t.notes),
        ].join(','));
      }

      const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `finances-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      URL.revokeObjectURL(url);

      setMessage(`Exported ${transactions.length} transactions.`);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Export failed.');
    } finally {
      setBusy(false);
    }
  }

  if (changingPassword) {
    return (
      <SetPassword mode="change"
                   onDone={() => setChangingPassword(false)}
                   onCancel={() => setChangingPassword(false)} />
    );
  }

  return (
    <div className="screen">
      <div className="screen-head">
        <div>
          <span className="eyebrow">Account</span>
          <h1>Settings</h1>
        </div>
        <button className="btn btn-ghost btn-sm" onClick={() => navigate('dashboard')}>Done</button>
      </div>

      <div className="card">
        <div className="card-head"><h2>Signed in as</h2></div>
        <p className="mono" style={{ color: 'var(--muted)', margin: 0, fontSize: '0.85rem' }}>
          {session.user.email}
        </p>
        <button className="btn btn-ghost" style={{ marginTop: '0.85rem' }}
                onClick={() => setChangingPassword(true)}>
          Change password
        </button>
        <p style={{ color: 'var(--faint)', fontSize: '0.74rem', marginTop: '0.6rem' }}>
          Changes it here and now — no email round trip.
        </p>
      </div>

      <div className="card">
        <div className="card-head"><h2>Customize</h2></div>
        <button className="btn btn-ghost" onClick={() => navigate('categories')}>
          Categories
        </button>
        <button className="btn btn-ghost" style={{ marginTop: '0.5rem' }}
                onClick={() => navigate('accounts')}>
          Accounts
        </button>
        <button className="btn btn-ghost" style={{ marginTop: '0.5rem' }}
                onClick={() => navigate('rules')}>
          Rules
        </button>
        <p style={{ color: 'var(--faint)', fontSize: '0.74rem', marginTop: '0.75rem' }}>
          Rename accounts, set balances, manage categories, and set rules that classify transactions automatically.
        </p>
      </div>

      <div className="card">
        <div className="card-head"><h2>Bank sync</h2></div>
        <button className="btn btn-ghost" onClick={() => navigate('sync')}>
          Manage bank connections
        </button>
        <p style={{ color: 'var(--faint)', fontSize: '0.74rem', marginTop: '0.75rem' }}>
          Connect accounts through SimpleFIN so transactions import automatically.
          Cash and tips still get logged by hand.
        </p>
      </div>

      <div className="card">
        <div className="card-head"><h2>Your data</h2></div>
        <button className="btn btn-ghost" onClick={exportCsv} disabled={busy}>
          {busy ? 'Exporting…' : 'Export everything as CSV'}
        </button>
        {message && <div className="banner info" style={{ marginTop: '0.75rem' }}>{message}</div>}
        <p style={{ color: 'var(--faint)', fontSize: '0.74rem', marginTop: '0.75rem' }}>
          Opens in Excel or Google Sheets. Your data is yours — export it any time.
        </p>
      </div>

      <button className="btn btn-ghost" onClick={() => supabase.auth.signOut()}>
        Sign out
      </button>
    </div>
  );
}
