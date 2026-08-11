import { useState } from 'react';
import { getConnection, runSync } from '../lib/sync';
import { useAsync } from '../lib/useAsync';

interface Props {
  version: number;
  onSynced: () => void;
}

function ago(iso: string | null): string {
  if (!iso) return 'never synced';
  const mins = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
  if (mins < 1) return 'synced just now';
  if (mins < 60) return `synced ${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `synced ${hours}h ago`;
  return `synced ${Math.floor(hours / 24)}d ago`;
}

/**
 * Sync control, surfaced where balances are read rather than buried in
 * settings. Automatic sync runs twice a day, but when a number looks wrong the
 * first instinct is to refresh it — and having to hunt through Settings for
 * that is its own small failure.
 */
export default function SyncButton({ version, onSynced }: Props) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState('');
  const [error, setError] = useState('');
  const [localVersion, setLocalVersion] = useState(0);

  const state = useAsync(() => getConnection(), [version, localVersion]);
  const connection = state.data;

  if (!connection) return null;

  async function onSync() {
    setBusy(true); setError(''); setResult('');
    try {
      const r = await runSync();
      setResult(
        r.imported > 0
          ? `${r.imported} new transaction${r.imported === 1 ? '' : 's'}`
          : 'Already up to date',
      );
      if (r.unlinked_accounts > 0) {
        setError(`${r.unlinked_accounts} account${r.unlinked_accounts === 1 ? '' : 's'} not mapped yet — nothing imports from ${r.unlinked_accounts === 1 ? 'it' : 'them'}.`);
      }
      setLocalVersion((v) => v + 1);
      onSynced();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sync failed.');
    } finally {
      setBusy(false);
    }
  }

  const stale = connection.last_synced_at
    ? (Date.now() - new Date(connection.last_synced_at).getTime()) / 3_600_000 > 14
    : true;

  return (
    <div className="card" style={{ padding: '0.75rem 0.9rem' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontWeight: 600, fontSize: '0.9rem' }}>
            Bank sync
            {connection.status === 'error' && (
              <span style={{ color: 'var(--neg)', marginLeft: '0.4rem' }}>· problem</span>
            )}
          </div>
          <div style={{ fontSize: '0.75rem', color: stale ? 'var(--warn)' : 'var(--faint)' }}>
            {ago(connection.last_synced_at)}
            {stale && ' ⚠'}
            <span style={{ color: 'var(--faint)' }}> · auto 6am &amp; noon</span>
          </div>
        </div>
        <button className="btn btn-sm" onClick={onSync} disabled={busy}
                style={{ minWidth: '5.5rem' }}>
          {busy ? 'Syncing…' : 'Sync now'}
        </button>
      </div>

      {result && (
        <div style={{ marginTop: '0.5rem', fontSize: '0.78rem', color: 'var(--pos)' }}>
          {result}
        </div>
      )}
      {(error || connection.last_error) && (
        <div style={{ marginTop: '0.5rem', fontSize: '0.78rem', color: 'var(--warn)' }}>
          {error || connection.last_error}
        </div>
      )}
    </div>
  );
}
