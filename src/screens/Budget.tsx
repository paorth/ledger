import { useState } from 'react';
import {
  clearAllocation, confirmMonth, getMonth, setFixed, setForecast, setGoalActual,
  setPercent, type ResolvedAllocation,
} from '../lib/budget';
import { centsToInput, formatCents, formatCentsCompact, parseCents } from '../lib/money';
import { useAsync } from '../lib/useAsync';
import GoalSheet from './GoalSheet';

interface Props { userId: string; version: number; onChanged: () => void }

const pct = (bps: number | null) => ((bps ?? 0) / 100).toFixed(bps && bps % 100 ? 1 : 0);

export default function Budget({ userId, version, onChanged }: Props) {
  const now = new Date();
  const [year, setYear] = useState(now.getFullYear());
  const [month, setMonth] = useState(now.getMonth() + 1);
  const [localVersion, setLocalVersion] = useState(0);
  const [editing, setEditing] = useState<ResolvedAllocation | null>(null);
  const [goalSheet, setGoalSheet] = useState<'new' | string | null>(null);
  const [error, setError] = useState('');

  const state = useAsync(() => getMonth(year, month), [userId, version, localVersion, year, month]);
  const reload = () => { setLocalVersion((v) => v + 1); onChanged(); };

  function shiftMonth(delta: number) {
    const d = new Date(year, month - 1 + delta, 1);
    setYear(d.getFullYear());
    setMonth(d.getMonth() + 1);
    setEditing(null);
  }

  const label = new Date(year, month - 1, 1)
    .toLocaleString('en-US', { month: 'long', year: 'numeric' });

  if (state.loading) return <div className="screen"><div className="spinner" /></div>;
  if (state.error) return <div className="screen"><div className="banner error">{state.error}</div></div>;
  if (!state.data) return null;

  const { plan, allocations, categories, sources, forecasts, goals, progress, contributions, spentByCategory, expectedSpare } = state.data;

  const planned = allocations.reduce((s, a) => s + a.resolved_cents, 0)
    + contributions.reduce((s, c) => s + c.resolved_planned_cents, 0);
  const spent = Object.values(spentByCategory).reduce((s, v) => s + v, 0);
  const unallocated = plan.effective_income_cents - planned;

  const spendingCategories = categories.filter((c) => c.kind === 'expense');
  const allocated = new Map(allocations.map((a) => [a.category_id, a]));

  return (
    <div className="screen">
      <div className="screen-head">
        <div>
          <span className="eyebrow">Plan</span>
          <h1>Budget</h1>
        </div>
        {plan.status === 'confirmed' ? (
          <span className="btn btn-ghost btn-sm" style={{ color: 'var(--pos)', cursor: 'default' }}>
            ✓ Confirmed
          </span>
        ) : (
          <button className="btn btn-sm" onClick={async () => {
            try { await confirmMonth(plan.period_id); reload(); }
            catch (e) { setError(e instanceof Error ? e.message : 'Could not confirm.'); }
          }}>
            Confirm month
          </button>
        )}
      </div>

      <div className="seg">
        <button type="button" onClick={() => shiftMonth(-1)} aria-label="Previous month">‹</button>
        <button type="button" className="active" style={{ flex: 3 }}>{label}</button>
        <button type="button" onClick={() => shiftMonth(1)} aria-label="Next month">›</button>
      </div>

      {error && <div className="banner error">{error}</div>}

      {/* The four stages, in the order they resolve. */}
      <div className="hero">
        <span className="eyebrow">Expected income</span>
        <div className="amount mono" style={{ fontSize: '2rem' }}>
          {formatCents(plan.effective_income_cents)}
        </div>
        <div className="sub" style={{ marginTop: '0.5rem' }}>
          {formatCentsCompact(plan.fixed_cents + plan.goals_fixed_cents)} fixed ·{' '}
          {formatCentsCompact(plan.pool_cents)} to divide ·{' '}
          <span style={{ color: plan.surplus_cents > 0 ? 'var(--pos)' : 'var(--muted)' }}>
            {formatCentsCompact(plan.surplus_cents)} spare
          </span>
        </div>
        {unallocated !== 0 && (
          <div style={{ marginTop: '0.6rem', fontSize: '0.78rem',
                        color: unallocated < 0 ? 'var(--neg)' : 'var(--warn)' }}>
            {unallocated < 0
              ? `Planned ${formatCentsCompact(-unallocated)} more than you expect to earn.`
              : `${formatCentsCompact(unallocated)} not yet given a job.`}
          </div>
        )}
      </div>

      {/* Income per job — the prediction the percentages are built on. */}
      <div className="card">
        <div className="card-head">
          <h2>Income by job</h2>
          <span className="mono" style={{ fontSize: '0.72rem', color: 'var(--faint)' }}>
            actual {formatCentsCompact(plan.actual_income_cents)}
          </span>
        </div>
        {sources.length === 0 ? (
          <p className="empty" style={{ padding: '0.6rem 0' }}>
            No jobs yet — add one in Settings to forecast income.
          </p>
        ) : sources.map((src) => {
          const f = forecasts.find((x) => x.income_source_id === src.id);
          return (
            <div className="row" key={src.id}>
              <div className="grow">
                <div className="title">{src.name}</div>
                <div className="sub">
                  {formatCentsCompact(src.weekly_estimate_cents)}/week estimate
                </div>
              </div>
              <input
                className="mono" inputMode="decimal" defaultValue={centsToInput(f?.predicted_cents ?? 0)}
                style={{ width: '7rem', textAlign: 'right' }}
                aria-label={`Predicted income from ${src.name}`}
                onBlur={async (e) => {
                  const cents = parseCents(e.target.value);
                  if (cents === null || cents < 0) return;
                  try { await setForecast(userId, plan.period_id, src.id, cents); reload(); }
                  catch (err) { setError(err instanceof Error ? err.message : 'Could not save.'); }
                }}
              />
            </div>
          );
        })}
        <p style={{ color: 'var(--faint)', fontSize: '0.72rem', marginTop: '0.6rem' }}>
          Predicted for this month. Once you actually earn more than predicted,
          the higher figure is used.
        </p>
      </div>

      {/* Spending categories: fixed dollars or a percentage. */}
      <div className="card">
        <div className="card-head"><h2>Categories</h2></div>
        {spendingCategories.map((c) => {
          const a = allocated.get(c.id);
          const amount = a?.resolved_cents ?? 0;
          const used = spentByCategory[c.id] ?? 0;
          const ratio = amount > 0 ? used / amount : used > 0 ? 1 : 0;
          const over = amount > 0 && used > amount;

          return (
            <div className="row" key={c.id} style={{ display: 'block' }}>
              <div className="row-tappable"
                   style={{ display: 'flex', alignItems: 'center', gap: '0.7rem' }}
                   role="button" tabIndex={0}
                   onClick={() => setEditing(a ?? {
                     allocation_id: '', period_id: plan.period_id, category_id: c.id,
                     category_name: c.name, color: c.color, mode: 'fixed',
                     percent_bps: null, resolved_cents: 0,
                   })}
                   onKeyDown={(e) => { if (e.key === 'Enter') setEditing(a ?? null); }}>
                <span className="dot" style={{ background: c.color, color: c.color }} />
                <div className="grow">
                  <div className="title">
                    {c.name}
                    {a && a.mode !== 'fixed' && (
                      <span style={{ color: 'var(--accent)', fontSize: '0.72rem', marginLeft: '0.35rem' }}>
                        {pct(a.percent_bps)}% of {a.mode === 'percent_of_pool' ? 'pool' : 'spare'}
                      </span>
                    )}
                  </div>
                  <div className="sub mono">
                    {formatCents(used)} of {amount > 0 ? formatCents(amount) : 'nothing'}
                  </div>
                </div>
                <div className={`amount mono ${over ? 'negative' : ''}`}>
                  {amount > 0 ? formatCents(amount - used) : '—'}
                </div>
                <span style={{ color: 'var(--faint)' }} aria-hidden="true">›</span>
              </div>
              {amount > 0 && (
                <div className="meter">
                  <span className={over ? 'over' : ratio > 0.85 ? 'close' : ''}
                        style={{ width: `${Math.min(100, ratio * 100)}%`, background: over ? undefined : c.color }} />
                </div>
              )}
            </div>
          );
        })}
        <p style={{ color: 'var(--faint)', fontSize: '0.72rem', marginTop: '0.6rem' }}>
          Tap a category to set a fixed amount or a percentage.
        </p>
      </div>

      {/* Savings goals. */}
      <div className="card">
        <div className="card-head">
          <h2>Saving for</h2>
          <button className="btn btn-ghost btn-sm" onClick={() => setGoalSheet('new')}>Add goal</button>
        </div>
        {goals.length === 0 ? (
          <p className="empty" style={{ padding: '0.6rem 0' }}>
            Nothing yet. Add something you're saving toward.
          </p>
        ) : goals.map((g) => {
          const p = progress.find((x) => x.goal_id === g.id);
          const c = contributions.find((x) => x.goal_id === g.id);
          const ratio = p ? Number(p.progress_ratio) : 0;
          return (
            <div className="row" key={g.id} style={{ display: 'block' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.7rem' }}>
                <div className="grow row-tappable" role="button" tabIndex={0}
                     onClick={() => setGoalSheet(g.id)}
                     onKeyDown={(e) => { if (e.key === 'Enter') setGoalSheet(g.id); }}>
                  <div className="title">
                    {g.name}
                    {g.funding_mode === 'percent_of_surplus' && (
                      <span style={{ color: 'var(--accent)', fontSize: '0.72rem', marginLeft: '0.35rem' }}>
                        {pct(g.surplus_percent_bps)}% of spare
                      </span>
                    )}
                  </div>
                  <div className="sub mono">
                    {formatCentsCompact(p?.saved_cents ?? 0)} of {formatCentsCompact(g.target_cents)}
                    {p?.months_remaining != null && ` · ${p.months_remaining} months left`}
                  </div>
                </div>
                <div style={{ textAlign: 'right' }}>
                  <div className="amount mono">{formatCents(c?.resolved_planned_cents ?? 0)}</div>
                  <div className="sub" style={{ fontSize: '0.62rem' }}>this month</div>
                </div>
              </div>
              <div className="meter">
                <span style={{ width: `${Math.min(100, ratio * 100)}%`, background: g.color }} />
              </div>
              {c && (
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginTop: '0.5rem' }}>
                  <span style={{ fontSize: '0.72rem', color: 'var(--faint)' }}>Actually saved</span>
                  <input className="mono" inputMode="decimal" defaultValue={centsToInput(c.actual_cents)}
                         style={{ width: '6.5rem', textAlign: 'right' }}
                         aria-label={`Actual saved toward ${g.name}`}
                         onBlur={async (e) => {
                           const cents = parseCents(e.target.value);
                           if (cents === null || cents < 0) return;
                           try { await setGoalActual(c.contribution_id, cents); reload(); }
                           catch (err) { setError(err instanceof Error ? err.message : 'Could not save.'); }
                         }} />
                </div>
              )}
            </div>
          );
        })}
      </div>

      <p style={{ color: 'var(--faint)', fontSize: '0.74rem', textAlign: 'center' }}>
        {formatCents(spent)} spent so far this month.
        {plan.status === 'draft' && ' This month isn’t confirmed yet.'}
      </p>

      {editing && (
        <AllocationSheet
          userId={userId}
          allocation={editing}
          pool={plan.pool_cents}
          surplus={plan.surplus_cents}
          onSaved={() => { setEditing(null); reload(); }}
          onCancel={() => setEditing(null)}
          onError={setError}
        />
      )}

      {goalSheet && (
        <GoalSheet
          userId={userId}
          goal={goalSheet === 'new' ? null : goals.find((g) => g.id === goalSheet) ?? null}
          surplus={plan.surplus_cents}
          expectedSpare={expectedSpare}
          onSaved={() => { setGoalSheet(null); reload(); }}
          onCancel={() => setGoalSheet(null)}
        />
      )}
    </div>
  );
}

/** Set a category to a fixed amount, a share of the pool, or a share of what's spare. */
function AllocationSheet({ userId, allocation, pool, surplus, onSaved, onCancel, onError }: {
  userId: string;
  allocation: ResolvedAllocation;
  pool: number;
  surplus: number;
  onSaved: () => void;
  onCancel: () => void;
  onError: (m: string) => void;
}) {
  const [mode, setMode] = useState(allocation.mode);
  const [amount, setAmount] = useState(centsToInput(allocation.resolved_cents));
  const [bps, setBps] = useState(allocation.percent_bps ?? 500);
  const [busy, setBusy] = useState(false);

  const base = mode === 'percent_of_surplus' ? surplus : pool;
  const preview = Math.round((base * bps) / 10000);

  async function save() {
    setBusy(true);
    try {
      if (mode === 'fixed') {
        const cents = parseCents(amount);
        if (cents === null || cents < 0) { onError('Enter an amount.'); setBusy(false); return; }
        await setFixed(userId, allocation.period_id, allocation.category_id, cents);
      } else {
        await setPercent(userId, allocation.period_id, allocation.category_id, mode, bps);
      }
      onSaved();
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Could not save.');
      setBusy(false);
    }
  }

  return (
    <div className="sheet-backdrop" onClick={onCancel}>
      <div className="sheet" onClick={(e) => e.stopPropagation()}>
        <div className="sheet-grip" aria-hidden="true" />
        <div className="card-head"><h2>{allocation.category_name}</h2></div>

        <div className="field" style={{ marginBottom: '0.9rem' }}>
          <span className="label">How much</span>
          <div className="seg">
            <button type="button" className={mode === 'fixed' ? 'active' : ''}
                    onClick={() => setMode('fixed')}>Fixed</button>
            <button type="button" className={mode === 'percent_of_pool' ? 'active' : ''}
                    onClick={() => setMode('percent_of_pool')}>% of pool</button>
            <button type="button" className={mode === 'percent_of_surplus' ? 'active' : ''}
                    onClick={() => setMode('percent_of_surplus')}>% of spare</button>
          </div>
        </div>

        {mode === 'fixed' ? (
          <div className="field" style={{ marginBottom: '1rem' }}>
            <label htmlFor="alloc-amount">Amount each month</label>
            <input id="alloc-amount" className="mono" inputMode="decimal" value={amount}
                   onChange={(e) => setAmount(e.target.value)} autoFocus />
            <span style={{ fontSize: '0.72rem', color: 'var(--faint)' }}>
              Taken off the top, before percentages are worked out.
            </span>
          </div>
        ) : (
          <div className="field" style={{ marginBottom: '1rem' }}>
            <label htmlFor="alloc-pct">
              {pct(bps)}% of {mode === 'percent_of_pool' ? 'the pool' : 'what’s spare'}
            </label>
            <input id="alloc-pct" type="range" min={0} max={5000} step={50} value={bps}
                   onChange={(e) => setBps(Number(e.target.value))}
                   style={{ padding: 0 }} />
            <div className="mono" style={{ fontSize: '1.3rem', fontWeight: 660, marginTop: '0.3rem' }}>
              {formatCents(preview)}
              <span style={{ fontSize: '0.72rem', color: 'var(--faint)', fontWeight: 400 }}>
                {' '}of {formatCentsCompact(base)} this month
              </span>
            </div>
            <span style={{ fontSize: '0.72rem', color: 'var(--faint)' }}>
              {mode === 'percent_of_pool'
                ? 'A share of what’s left after fixed costs.'
                : 'Only gets money if anything is left after the percentages.'}
            </span>
          </div>
        )}

        <button className="btn" onClick={save} disabled={busy}>
          {busy ? 'Saving…' : 'Save'}
        </button>
        <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.6rem' }}>
          <button className="btn btn-ghost" onClick={onCancel} disabled={busy}>Cancel</button>
          {allocation.allocation_id && (
            <button className="btn btn-ghost" disabled={busy} onClick={async () => {
              setBusy(true);
              try { await clearAllocation(allocation.period_id, allocation.category_id); onSaved(); }
              catch (err) { onError(err instanceof Error ? err.message : 'Could not clear.'); setBusy(false); }
            }}>
              Remove
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
