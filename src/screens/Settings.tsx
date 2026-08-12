import { useEffect, useState } from 'react';
import SetPassword from './SetPassword';
import type { Session } from '@supabase/supabase-js';
import { getAccounts, getCategories, getTransactions } from '../lib/db';
import { centsToInput } from '../lib/money';
import { supabase } from '../lib/supabase';
import { navigate } from '../lib/router';
import {
  enrol, forget, isBiometricAvailable, isEnrolled, unlockStrength,
} from '../lib/biometric';

interface Props { session: Session }

/**
 * Face ID setup. Kept beside the password because that is what it replaces —
 * and because turning it off must be as findable as turning it on.
 */
function BiometricCard({ session }: Props) {
  const [available, setAvailable] = useState(false);
  const [enrolled, setEnrolled] = useState(isEnrolled());
  const [strength, setStrength] = useState(unlockStrength());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => { void isBiometricAvailable().then(setAvailable); }, []);

  // Nothing to offer on a device without a sensor, or over plain HTTP.
  if (!available && !enrolled) return null;

  async function enable() {
    setBusy(true); setError(''); setNotice('');
    try {
      // Enrolment stores the CURRENT refresh token, so it has to come from a
      // live session rather than whatever was cached at page load.
      const { data, error: sessionError } = await supabase.auth.getSession();
      const token = data.session?.refresh_token;
      if (sessionError || !token) throw new Error('Sign in again before turning this on.');

      const got = await enrol(session.user.id, session.user.email ?? '', token);
      setEnrolled(true);
      setStrength(got);
      setNotice(got === 'encrypted'
        ? 'Face ID is on. Your sign-in is encrypted on this device.'
        : 'Face ID is on for this device.');
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not turn on Face ID.';
      // A cancelled prompt is not a failure worth a red banner.
      setError(/cancel|NotAllowed/i.test(message) ? '' : message);
    } finally {
      setBusy(false);
    }
  }

  function disable() {
    forget();
    setEnrolled(false);
    setStrength(null);
    setNotice('Face ID is off. The saved sign-in has been erased from this device.');
  }

  return (
    <div className="card">
      <div className="card-head"><h2>Face ID</h2></div>

      {error && <div className="banner error">{error}</div>}
      {notice && <div className="banner ok">{notice}</div>}

      {enrolled ? (
        <>
          <p style={{ color: 'var(--muted)', fontSize: '0.85rem', margin: 0 }}>
            On for this device — unlock without typing your password.
          </p>
          <button className="btn btn-ghost" style={{ marginTop: '0.85rem' }}
                  onClick={disable} disabled={busy}>
            Turn off on this device
          </button>
          <p style={{ color: 'var(--faint)', fontSize: '0.74rem', marginTop: '0.6rem' }}>
            {strength === 'encrypted'
              ? 'Your saved sign-in is encrypted with a key only Face ID can produce.'
              : "This browser can't encrypt the saved sign-in, so Face ID guards it "
                + 'without scrambling it. Fine on a phone only you unlock; turn it off '
                + 'on a shared computer.'}
          </p>
        </>
      ) : (
        <>
          <p style={{ color: 'var(--muted)', fontSize: '0.85rem', margin: 0 }}>
            Skip the password on this device. Your password keeps working, and
            this only applies here — not on your other devices.
          </p>
          <button className="btn btn-ghost" style={{ marginTop: '0.85rem' }}
                  onClick={enable} disabled={busy}>
            {busy ? 'Waiting for Face ID…' : 'Turn on for this device'}
          </button>
          <p style={{ color: 'var(--faint)', fontSize: '0.74rem', marginTop: '0.6rem' }}>
            On iPhone, add the app to your Home Screen first — Face ID is
            unavailable to a page running in a Safari tab.
          </p>
        </>
      )}
    </div>
  );
}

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

      <BiometricCard session={session} />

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
