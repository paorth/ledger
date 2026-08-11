import { useState, type FormEvent } from 'react';
import { supabase } from '../lib/supabase';

type Mode = 'signin' | 'signup' | 'reset';

export default function Auth() {
  const [mode, setMode] = useState<Mode>('signin');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(''); setNotice('');

    try {
      if (mode === 'signin') {
        const { error } = await supabase.auth.signInWithPassword({ email, password });
        if (error) throw error;
        // onAuthStateChange in App swaps the screen; nothing to do here.
      } else if (mode === 'signup') {
        const { error } = await supabase.auth.signUp({
          email,
          password,
          options: { data: { display_name: name.trim() || null } },
        });
        if (error) throw error;
        setNotice('Check your email to confirm the account, then sign in.');
        setMode('signin');
      } else {
        const { error } = await supabase.auth.resetPasswordForEmail(email, {
          redirectTo: window.location.origin,
        });
        if (error) throw error;
        setNotice('If that email has an account, a reset link is on its way.');
        setMode('signin');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="center-screen">
      <form className="card auth-card" onSubmit={onSubmit}>
        {/* Left-aligned, with a drawn mark — not a centered emoji hero. */}
        <div style={{ marginBottom: '1.4rem' }}>
          <svg width="34" height="34" viewBox="0 0 24 24" fill="none" aria-hidden="true"
               style={{ marginBottom: '0.85rem', display: 'block' }}>
            <path d="M3 19h18M7 19V9.5M12 19V5M17 19v-7"
                  stroke="var(--accent)" strokeWidth="1.7" strokeLinecap="round" />
          </svg>
          <h1>
            {mode === 'signin' ? 'Welcome back' : mode === 'signup' ? 'Create your account' : 'Reset password'}
          </h1>
          <p style={{ color: 'var(--muted)', fontSize: '0.85rem', marginTop: '0.4rem', marginBottom: 0 }}>
            {mode === 'signup'
              ? 'Your books stay private to you — nobody else can see them.'
              : mode === 'reset'
                ? "We'll email you a link to set a new password."
                : 'Spending, budgets, and net worth in one place.'}
          </p>
        </div>

        {mode === 'signup' && (
          <div className="field" style={{ marginBottom: '0.85rem' }}>
            <label htmlFor="name">Name</label>
            <input id="name" value={name} onChange={(e) => setName(e.target.value)}
                   autoComplete="name" placeholder="Parker" />
          </div>
        )}

        <div className="field" style={{ marginBottom: '0.85rem' }}>
          <label htmlFor="email">Email</label>
          <input id="email" type="email" required value={email}
                 onChange={(e) => setEmail(e.target.value)}
                 autoComplete="email" inputMode="email" />
        </div>

        {mode !== 'reset' && (
          <div className="field" style={{ marginBottom: '0.85rem' }}>
            <label htmlFor="password">Password</label>
            <input id="password" type="password" required minLength={8} value={password}
                   onChange={(e) => setPassword(e.target.value)}
                   autoComplete={mode === 'signup' ? 'new-password' : 'current-password'} />
            {mode === 'signup' && (
              <span style={{ fontSize: '0.75rem', color: 'var(--faint)' }}>
                At least 8 characters.
              </span>
            )}
          </div>
        )}

        {error && <div className="banner error" style={{ marginBottom: '0.85rem' }}>{error}</div>}
        {notice && <div className="banner ok" style={{ marginBottom: '0.85rem' }}>{notice}</div>}

        <button className="btn" type="submit" disabled={busy}>
          {busy ? 'Working…'
            : mode === 'signin' ? 'Sign in'
            : mode === 'signup' ? 'Create account'
            : 'Send reset link'}
        </button>

        <div style={{ marginTop: '1rem', textAlign: 'center', fontSize: '0.83rem' }}>
          {mode === 'signin' ? (
            <>
              <button type="button" className="btn btn-ghost btn-sm"
                      onClick={() => { setMode('signup'); setError(''); }}>
                Create an account
              </button>
              <button type="button" className="btn btn-ghost btn-sm" style={{ marginLeft: '0.5rem' }}
                      onClick={() => { setMode('reset'); setError(''); }}>
                Forgot password
              </button>
            </>
          ) : (
            <button type="button" className="btn btn-ghost btn-sm"
                    onClick={() => { setMode('signin'); setError(''); }}>
              Back to sign in
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
