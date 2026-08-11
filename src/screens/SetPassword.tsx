import { useState, type FormEvent } from 'react';
import { supabase } from '../lib/supabase';

interface Props {
  /** Recovery links sign the user in first, so this screen must be unskippable. */
  mode: 'recovery' | 'change';
  onDone: () => void;
  onCancel?: () => void;
}

/**
 * Sets a new password.
 *
 * A Supabase recovery link authenticates the user and then emits a
 * PASSWORD_RECOVERY event — it does NOT open a reset form on its own. Without
 * this screen the link silently just logs you in, which is exactly what
 * happened before: the reset appeared to work and never changed anything.
 */
export default function SetPassword({ mode, onDone, onCancel }: Props) {
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const tooShort = password.length > 0 && password.length < 8;
  const mismatch = confirm.length > 0 && password !== confirm;
  const valid = password.length >= 8 && password === confirm;

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!valid) return;
    setBusy(true); setError('');
    try {
      const { error } = await supabase.auth.updateUser({ password });
      if (error) throw error;
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not set the password.');
    } finally {
      setBusy(false);
    }
  }

  const recovery = mode === 'recovery';

  return (
    <div className={recovery ? 'center-screen' : 'screen'}>
      <form className={recovery ? 'card auth-card' : 'card'} onSubmit={onSubmit}>
        <div style={{ marginBottom: '1.2rem' }}>
          <span className="eyebrow">{recovery ? 'Password reset' : 'Account'}</span>
          <h1 style={{ fontSize: recovery ? undefined : '1.05rem' }}>
            {recovery ? 'Set a new password' : 'Change password'}
          </h1>
          {recovery && (
            <p style={{ color: 'var(--muted)', fontSize: '0.85rem', marginTop: '0.4rem', marginBottom: 0 }}>
              You're signed in from the reset link. Choose a new password to finish.
            </p>
          )}
        </div>

        <div className="field" style={{ marginBottom: '0.85rem' }}>
          <label htmlFor="new-password">New password</label>
          <input
            id="new-password" type="password" required minLength={8}
            value={password} onChange={(e) => setPassword(e.target.value)}
            autoComplete="new-password" autoFocus
          />
          <span style={{ fontSize: '0.72rem', color: tooShort ? 'var(--neg)' : 'var(--faint)' }}>
            {tooShort ? 'At least 8 characters.' : 'At least 8 characters.'}
          </span>
        </div>

        <div className="field" style={{ marginBottom: '0.85rem' }}>
          <label htmlFor="confirm-password">Confirm</label>
          <input
            id="confirm-password" type="password" required
            value={confirm} onChange={(e) => setConfirm(e.target.value)}
            autoComplete="new-password"
          />
          {mismatch && (
            <span style={{ fontSize: '0.72rem', color: 'var(--neg)' }}>
              These don't match.
            </span>
          )}
        </div>

        {error && <div className="banner error" style={{ marginBottom: '0.85rem' }}>{error}</div>}

        <button className="btn" type="submit" disabled={!valid || busy}>
          {busy ? 'Saving…' : 'Save password'}
        </button>

        {onCancel && (
          <button type="button" className="btn btn-ghost" style={{ marginTop: '0.6rem' }}
                  onClick={onCancel}>
            Cancel
          </button>
        )}
      </form>
    </div>
  );
}
