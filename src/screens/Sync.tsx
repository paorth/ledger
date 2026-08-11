import { useState } from 'react';
import { getAccounts } from '../lib/db';
import { formatCents } from '../lib/money';
import { navigate } from '../lib/router';
import {
  connectBank, getConnection, getRecentRuns, getReviewCount,
  getSyncAccounts, mapSyncAccount, runSync,
} from '../lib/sync';
import { useAsync } from '../lib/useAsync';

interface Props { userId: string; version: number; onChanged: () => void }

function relative(iso: string | null): string {
  if (!iso) return 'never';
  const mins = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

export default function Sync({ userId, version, onChanged }: Props) {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [localVersion, setLocalVersion] = useState(0);

  const state = useAsync(async () => {
    const connection = await getConnection();
    const [syncAccounts, accounts, runs, reviewCount] = await Promise.all([
      connection ? getSyncAccounts() : Promise.resolve([]),
      getAccounts(),
      connection ? getRecentRuns() : Promise.resolve([]),
      getReviewCount(),
    ]);
    return { connection, syncAccounts, accounts, runs, reviewCount };
  }, [userId, version, localVersion]);

  const reload = () => { setLocalVersion((v) => v + 1); onChanged(); };

  async function onConnect() {
    if (!token.trim()) { setError('Paste the setup token from SimpleFIN.'); return; }
    setBusy(true); setError(''); setMessage('');
    try {
      await connectBank(token);
      setToken('');
      setMessage('Bank connected. Now map each account below, then sync.');
      reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not connect.');
    } finally { setBusy(false); }
  }

  async function onSync() {
    setBusy(true); setError(''); setMessage('');
    try {
      const r = await runSync();
      const parts = [`${r.imported} imported`];
      if (r.skipped) parts.push(`${r.skipped} already had`);
      if (r.unlinked_accounts) parts.push(`${r.unlinked_accounts} account(s) not mapped yet`);
      setMessage(parts.join(' · '));
      if (r.provider_errors.length) setError(r.provider_errors.join(' '));
      reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sync failed.');
    } finally { setBusy(false); }
  }

  async function onMap(syncAccountId: string, value: string) {
    setError(''); setMessage('');
    try {
      const moved = value === '__ignore'
        ? await mapSyncAccount(syncAccountId, null, true)
        : await mapSyncAccount(syncAccountId, value || null, false);
      // Re-pointing existing transactions is invisible otherwise, and it
      // changes account totals — say so rather than let numbers shift silently.
      if (moved > 0) {
        setMessage(`Moved ${moved} already-imported transaction${moved === 1 ? '' : 's'} to this account.`);
      }
      reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save mapping.');
    }
  }

  if (state.loading) return <div className="screen"><div className="spinner" /></div>;
  if (state.error) return <div className="screen"><div className="banner error">{state.error}</div></div>;
  if (!state.data) return null;

  const { connection, syncAccounts, accounts, runs, reviewCount } = state.data;
  const unmapped = syncAccounts.filter((s) => !s.account_id && !s.ignored).length;

  return (
    <div className="screen">
      <div className="screen-head">
        <div>
          <span className="eyebrow">Bank sync</span>
          <h1>Connections</h1>
        </div>
        <button className="btn btn-ghost btn-sm" onClick={() => navigate('settings')}>Done</button>
      </div>

      {error && <div className="banner error">{error}</div>}
      {message && <div className="banner ok">{message}</div>}

      {!connection ? (
        <div className="card">
          <div className="card-head"><h2>Connect your banks</h2></div>
          <ol style={{ color: 'var(--muted)', fontSize: '0.85rem', paddingLeft: '1.1rem', lineHeight: 1.8 }}>
            <li>Sign up at <span className="mono">beta-bridge.simplefin.org</span> ($1.50/mo)</li>
            <li>Connect your banks there</li>
            <li>Create a token and paste it below</li>
          </ol>
          <div className="field" style={{ marginTop: '0.75rem' }}>
            <label htmlFor="token">Setup token</label>
            <textarea id="token" rows={3} value={token} className="mono"
                      onChange={(e) => setToken(e.target.value)}
                      placeholder="aHR0cHM6Ly9icmlkZ2Uuc2ltcGxlZmluLm9yZy8…" />
          </div>
          <button className="btn" style={{ marginTop: '0.75rem' }} onClick={onConnect} disabled={busy}>
            {busy ? 'Connecting…' : 'Connect'}
          </button>
          <p style={{ color: 'var(--faint)', fontSize: '0.74rem', marginTop: '0.7rem' }}>
            The token is exchanged on the server and stored where the app can't read it back.
            It works only once — if it fails, generate a new one.
          </p>
        </div>
      ) : (
        <>
          <div className="card">
            <div className="card-head">
              <h2>SimpleFIN</h2>
              <span className="mono" style={{ fontSize: '0.75rem', color: 'var(--faint)' }}>
                synced {relative(connection.last_synced_at)}
              </span>
            </div>
            {connection.status === 'error' && connection.last_error && (
              <div className="banner error" style={{ marginBottom: '0.75rem' }}>
                {connection.last_error}
              </div>
            )}
            <button className="btn" onClick={onSync} disabled={busy}>
              {busy ? 'Syncing…' : 'Sync now'}
            </button>
            {unmapped > 0 && (
              <p style={{ color: 'var(--warn)', fontSize: '0.78rem', marginTop: '0.7rem' }}>
                {unmapped} account{unmapped === 1 ? '' : 's'} below {unmapped === 1 ? 'is' : 'are'} not
                mapped yet — nothing imports from {unmapped === 1 ? 'it' : 'them'} until you pick a match.
              </p>
            )}
          </div>

          <div className="card">
            <div className="card-head"><h2>Account mapping</h2></div>
            {syncAccounts.length === 0 ? (
              <p className="empty">Run a sync to discover your bank accounts.</p>
            ) : syncAccounts.map((s) => (
              <div className="row" key={s.id} style={{ display: 'block' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
                  <div className="grow">
                    <div className="title truncate">{s.external_name || s.external_id}</div>
                    <div className="sub truncate">
                      {s.external_org}
                      {s.reported_balance_cents !== null &&
                        ` · bank says ${formatCents(s.reported_balance_cents)}`}
                    </div>
                  </div>
                </div>
                <select
                  style={{ marginTop: '0.5rem' }}
                  value={s.ignored ? '__ignore' : (s.account_id ?? '')}
                  onChange={(e) => onMap(s.id, e.target.value)}
                  aria-label={`Map ${s.external_name ?? 'account'}`}
                >
                  <option value="">— not mapped —</option>
                  {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                  <option value="__ignore">Ignore this account</option>
                </select>
              </div>
            ))}
          </div>

          {reviewCount > 0 && (
            <div className="card">
              <div className="card-head"><h2>Needs review</h2></div>
              <p style={{ color: 'var(--muted)', fontSize: '0.85rem', margin: 0 }}>
                {reviewCount} imported transaction{reviewCount === 1 ? '' : 's'} waiting to be
                checked and categorized.
              </p>
              <button className="btn btn-ghost" style={{ marginTop: '0.75rem' }}
                      onClick={() => navigate('ledger')}>
                Review in ledger
              </button>
            </div>
          )}

          <div className="card">
            <div className="card-head"><h2>Recent syncs</h2></div>
            {runs.length === 0 ? (
              <p className="empty">No syncs yet.</p>
            ) : runs.map((r) => (
              <div className="row" key={r.id}>
                <span className="dot" style={{
                  background: r.status === 'success' ? 'var(--accent)'
                    : r.status === 'error' ? 'var(--neg)' : 'var(--faint)',
                }} />
                <div className="grow">
                  <div className="title">
                    {r.status === 'error' ? 'Failed' : `${r.imported_count} imported`}
                  </div>
                  <div className="sub truncate">
                    {relative(r.started_at)}
                    {r.error_message && ` · ${r.error_message}`}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
