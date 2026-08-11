import { useState } from 'react';
import {
  archiveCategory, createCategory, getCategories, updateCategory, type CategoryInput,
} from '../lib/db';
import { navigate } from '../lib/router';
import { useAsync } from '../lib/useAsync';
import type { Category, CategoryKind } from '../lib/types';

interface Props { userId: string; version: number; onChanged: () => void }

const COLORS = ['#ef4444', '#f97316', '#e0a34a', '#4ec99a', '#0f9d76',
                '#0ea5e9', '#7c3aed', '#ec4899', '#64748b'];

export default function Categories({ userId, version, onChanged }: Props) {
  const [localVersion, setLocalVersion] = useState(0);
  const [editing, setEditing] = useState<Category | 'new' | null>(null);
  const [error, setError] = useState('');

  const state = useAsync(() => getCategories(), [userId, version, localVersion]);
  const reload = () => { setLocalVersion((v) => v + 1); onChanged(); };

  if (state.loading) return <div className="screen"><div className="spinner" /></div>;
  if (state.error) return <div className="screen"><div className="banner error">{state.error}</div></div>;

  const categories = state.data ?? [];
  const spending = categories.filter((c) => c.kind === 'expense');
  const income = categories.filter((c) => c.kind === 'income');

  return (
    <div className="screen">
      <div className="screen-head">
        <div>
          <span className="eyebrow">Customize</span>
          <h1>Categories</h1>
        </div>
        <button className="btn btn-ghost btn-sm" onClick={() => navigate('settings')}>Done</button>
      </div>

      {error && <div className="banner error">{error}</div>}

      <button className="btn" onClick={() => setEditing('new')}>Add category</button>

      {[['Spending', spending], ['Income', income]].map(([title, list]) => (
        <div className="card" key={title as string}>
          <div className="card-head"><h2>{title as string}</h2></div>
          {(list as Category[]).length === 0 ? (
            <p className="empty" style={{ padding: '0.7rem 0' }}>None yet.</p>
          ) : (list as Category[]).map((c) => (
            <div className="row row-tappable" key={c.id} onClick={() => setEditing(c)}
                 role="button" tabIndex={0}
                 onKeyDown={(e) => { if (e.key === 'Enter') setEditing(c); }}>
              <span className="dot" style={{ background: c.color, color: c.color }} />
              <div className="grow"><div className="title">{c.name}</div></div>
              <span style={{ color: 'var(--faint)' }} aria-hidden="true">›</span>
            </div>
          ))}
        </div>
      ))}

      <p style={{ color: 'var(--faint)', fontSize: '0.74rem', textAlign: 'center' }}>
        Hiding a category keeps its past transactions — they just stop appearing in pickers.
      </p>

      {editing && (
        <CategorySheet
          userId={userId}
          category={editing === 'new' ? null : editing}
          onSaved={() => { setEditing(null); reload(); }}
          onCancel={() => setEditing(null)}
          onError={setError}
        />
      )}
    </div>
  );
}

function CategorySheet({ userId, category, onSaved, onCancel, onError }: {
  userId: string;
  category: Category | null;
  onSaved: () => void;
  onCancel: () => void;
  onError: (m: string) => void;
}) {
  const [name, setName] = useState(category?.name ?? '');
  const [kind, setKind] = useState<CategoryKind>(category?.kind ?? 'expense');
  const [color, setColor] = useState(category?.color ?? COLORS[0]!);
  const [busy, setBusy] = useState(false);

  const valid = name.trim().length > 0;

  async function save() {
    if (!valid) return;
    setBusy(true);
    const input: CategoryInput = { name, kind, color };
    try {
      if (category) await updateCategory(category.id, input);
      else await createCategory(userId, input);
      onSaved();
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Could not save.');
      setBusy(false);
    }
  }

  async function archive() {
    if (!category) return;
    if (!confirm(`Hide "${category.name}"? Past transactions keep it.`)) return;
    setBusy(true);
    try {
      await archiveCategory(category.id);
      onSaved();
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Could not hide.');
      setBusy(false);
    }
  }

  return (
    <div className="sheet-backdrop" onClick={onCancel}>
      <div className="sheet" onClick={(e) => e.stopPropagation()}>
        <div className="sheet-grip" aria-hidden="true" />
        <div className="card-head">
          <h2>{category ? 'Edit category' : 'New category'}</h2>
        </div>

        <div className="field" style={{ marginBottom: '0.85rem' }}>
          <label htmlFor="cat-name">Name</label>
          <input id="cat-name" value={name} onChange={(e) => setName(e.target.value)}
                 placeholder="Groceries" autoFocus autoComplete="off" />
        </div>

        <div className="field" style={{ marginBottom: '0.85rem' }}>
          <span className="label">Type</span>
          <div className="seg">
            <button type="button" className={kind === 'expense' ? 'active' : ''}
                    onClick={() => setKind('expense')}>Spending</button>
            <button type="button" className={kind === 'income' ? 'active' : ''}
                    onClick={() => setKind('income')}>Income</button>
          </div>
        </div>

        <div className="field" style={{ marginBottom: '1rem' }}>
          <span className="label">Colour</span>
          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
            {COLORS.map((c) => (
              <button key={c} type="button" onClick={() => setColor(c)} aria-label={`Colour ${c}`}
                      style={{
                        width: 30, height: 30, borderRadius: '50%', background: c,
                        border: color === c ? '2px solid var(--text)' : '2px solid transparent',
                        cursor: 'pointer', padding: 0,
                      }} />
            ))}
          </div>
        </div>

        <button className="btn" onClick={save} disabled={!valid || busy}>
          {busy ? 'Saving…' : category ? 'Save changes' : 'Add category'}
        </button>
        <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.6rem' }}>
          <button className="btn btn-ghost" onClick={onCancel} disabled={busy}>Cancel</button>
          {category && (
            <button className="btn btn-ghost" onClick={archive} disabled={busy}>Hide</button>
          )}
        </div>
      </div>
    </div>
  );
}
