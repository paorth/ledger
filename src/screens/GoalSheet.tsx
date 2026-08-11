import { useState } from 'react';
import { archiveGoal, createGoal, updateGoal, type GoalInput, type SavingsGoal } from '../lib/budget';
import { setExpectedSpare } from '../lib/db';
import { centsToInput, formatCents, formatCentsCompact, parseCents } from '../lib/money';

interface Props {
  userId: string;
  goal: SavingsGoal | null;
  /** This month's computed spare, used as the default estimate. */
  surplus: number;
  /** The user's own estimate of typical monthly leftovers. */
  expectedSpare: number;
  onSaved: () => void;
  onCancel: () => void;
}

/** Whole months between now and a date, floored at zero. */
function monthsUntil(date: string): number {
  const ms = new Date(date).getTime() - Date.now();
  return Math.max(0, Math.floor(ms / (1000 * 60 * 60 * 24 * 30.44)));
}

export default function GoalSheet({
  userId, goal, surplus, expectedSpare, onSaved, onCancel,
}: Props) {
  const [name, setName] = useState(goal?.name ?? '');
  const [target, setTarget] = useState(goal ? centsToInput(goal.target_cents) : '');
  const [targetDate, setTargetDate] = useState(goal?.target_date ?? '');
  const [mode, setMode] = useState<'fixed' | 'percent_of_surplus'>(goal?.funding_mode ?? 'fixed');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const targetCents = parseCents(target) ?? 0;
  const months = targetDate ? monthsUntil(targetDate) : null;

  /**
   * The floor. With a cost and a date, anything below this simply doesn't get
   * there — so it isn't offered. Parker: "2000 that needs to get payed in 3
   * months - I cant choose to pay less than 666.67".
   */
  const required = months && months > 0 && targetCents > 0
    ? Math.ceil(targetCents / months)
    : 0;

  const [monthly, setMonthly] = useState(goal?.monthly_contribution_cents ?? 0);
  // A ceiling that leaves room to overshoot without the slider being useless.
  const maxMonthly = Math.max(required * 3, targetCents, 100_00);
  const effectiveMonthly = Math.max(monthly, required);

  // Percentage mode needs a dollar figure to be meaningful at all.
  const [spare, setSpare] = useState(expectedSpare || surplus);
  const [spareText, setSpareText] = useState(centsToInput(expectedSpare || surplus));
  const [bps, setBps] = useState(goal?.surplus_percent_bps ?? 500);
  const requiredBps = required > 0 && spare > 0
    ? Math.min(10000, Math.ceil((required / spare) * 10000))
    : 0;
  const effectiveBps = Math.max(bps, requiredBps);
  const percentMonthly = Math.round((spare * effectiveBps) / 10000);

  const perMonth = mode === 'fixed' ? effectiveMonthly : percentMonthly;
  const monthsNeeded = perMonth > 0 && targetCents > 0 ? Math.ceil(targetCents / perMonth) : null;
  // Even the whole of spare won't always get there.
  const impossible = mode === 'percent_of_surplus' && required > 0 && spare > 0 && requiredBps >= 10000
    && Math.round((spare * 10000) / 10000) < required;

  const valid = name.trim().length > 0 && targetCents > 0
    && (mode === 'percent_of_surplus' || effectiveMonthly > 0);

  async function save() {
    if (!valid) return;
    setBusy(true); setError('');
    const input: GoalInput = {
      name,
      targetCents,
      targetDate: targetDate || null,
      fundingMode: mode,
      monthlyContributionCents: effectiveMonthly,
      surplusPercentBps: effectiveBps,
    };
    try {
      if (goal) await updateGoal(goal.id, input);
      else await createGoal(userId, input);
      // Remember the spare estimate — it's a property of the person, not the goal.
      if (mode === 'percent_of_surplus' && spare !== expectedSpare) {
        await setExpectedSpare(spare);
      }
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save.');
      setBusy(false);
    }
  }

  return (
    <div className="sheet-backdrop" onClick={onCancel}>
      <div className="sheet" onClick={(e) => e.stopPropagation()}>
        <div className="sheet-grip" aria-hidden="true" />
        <div className="card-head"><h2>{goal ? 'Edit goal' : 'Saving for'}</h2></div>

        <div className="field" style={{ marginBottom: '0.85rem' }}>
          <label htmlFor="goal-name">What is it?</label>
          <input id="goal-name" value={name} onChange={(e) => setName(e.target.value)}
                 placeholder="Paying off the car" autoFocus autoComplete="off" />
        </div>

        <div className="grid-2" style={{ marginBottom: '0.85rem' }}>
          <div className="field">
            <label htmlFor="goal-target">Cost</label>
            <input id="goal-target" className="mono" inputMode="decimal" value={target}
                   onChange={(e) => setTarget(e.target.value)} placeholder="14000.00" />
          </div>
          <div className="field">
            <label htmlFor="goal-date">By when (optional)</label>
            <input id="goal-date" type="date" value={targetDate}
                   onChange={(e) => setTargetDate(e.target.value)} />
          </div>
        </div>

        {required > 0 && (
          <div className="banner info" style={{ marginBottom: '0.85rem' }}>
            {formatCentsCompact(targetCents)} in {months} month{months === 1 ? '' : 's'} needs at
            least <strong className="mono">{formatCents(required)}</strong> a month.
          </div>
        )}

        <div className="field" style={{ marginBottom: '0.85rem' }}>
          <span className="label">How to fund it</span>
          <div className="seg">
            <button type="button" className={mode === 'fixed' ? 'active' : ''}
                    onClick={() => setMode('fixed')}>Set amount</button>
            <button type="button" className={mode === 'percent_of_surplus' ? 'active' : ''}
                    onClick={() => setMode('percent_of_surplus')}>Share of spare</button>
          </div>
        </div>

        {mode === 'fixed' ? (
          <div className="field" style={{ marginBottom: '0.85rem' }}>
            <label htmlFor="goal-monthly">Each month</label>
            <div className="mono" style={{ fontSize: '1.6rem', fontWeight: 660, letterSpacing: '-0.03em' }}>
              {formatCents(effectiveMonthly)}
            </div>
            <input id="goal-monthly" type="range"
                   min={required} max={maxMonthly} step={500}
                   value={effectiveMonthly}
                   onChange={(e) => setMonthly(Number(e.target.value))}
                   style={{ padding: 0 }} />
            <div style={{ display: 'flex', justifyContent: 'space-between',
                          fontSize: '0.68rem', color: 'var(--faint)' }}>
              <span className="mono">
                {required > 0 ? `${formatCentsCompact(required)} min` : formatCentsCompact(0)}
              </span>
              <span className="mono">{formatCentsCompact(maxMonthly)}</span>
            </div>
            <span style={{ fontSize: '0.72rem', color: 'var(--faint)' }}>
              {required > 0
                ? "The slider won't go below what actually reaches your date."
                : 'Comes off the top with your fixed costs.'}
            </span>
          </div>
        ) : (
          <>
            <div className="field" style={{ marginBottom: '0.85rem' }}>
              <label htmlFor="goal-spare">Roughly how much is left over each month?</label>
              <input id="goal-spare" className="mono" inputMode="decimal" value={spareText}
                     onChange={(e) => {
                       setSpareText(e.target.value);
                       const c = parseCents(e.target.value);
                       if (c !== null && c >= 0) setSpare(c);
                     }}
                     placeholder="400.00" />
              <span style={{ fontSize: '0.72rem', color: 'var(--faint)' }}>
                Your estimate — a percentage means nothing without it. Saved for next time.
              </span>
            </div>

            <div className="field" style={{ marginBottom: '0.85rem' }}>
              <label htmlFor="goal-pct">
                {(effectiveBps / 100).toFixed(effectiveBps % 100 ? 1 : 0)}% of spare
              </label>
              <div className="mono" style={{ fontSize: '1.6rem', fontWeight: 660, letterSpacing: '-0.03em' }}>
                {formatCents(percentMonthly)}
              </div>
              <input id="goal-pct" type="range"
                     min={requiredBps} max={10000} step={50} value={effectiveBps}
                     onChange={(e) => setBps(Number(e.target.value))} style={{ padding: 0 }} />
              <div style={{ display: 'flex', justifyContent: 'space-between',
                            fontSize: '0.68rem', color: 'var(--faint)' }}>
                <span>{requiredBps > 0 ? `${(requiredBps / 100).toFixed(0)}% min` : '0%'}</span>
                <span>100%</span>
              </div>
            </div>
          </>
        )}

        {impossible && (
          <div className="banner error" style={{ marginBottom: '0.85rem' }}>
            Even all of your spare wouldn't reach {formatCentsCompact(targetCents)} by then.
            Push the date out, or fund it with a set amount instead.
          </div>
        )}

        {monthsNeeded !== null && !impossible && (
          <div className="banner info" style={{ marginBottom: '0.85rem' }}>
            {formatCents(perMonth)}/month reaches {formatCentsCompact(targetCents)} in{' '}
            <strong>{monthsNeeded} month{monthsNeeded === 1 ? '' : 's'}</strong>.
            {months !== null && (
              monthsNeeded <= months
                ? <span style={{ color: 'var(--pos)' }}> That makes your date.</span>
                : <span style={{ color: 'var(--warn)' }}>
                    {' '}That's {monthsNeeded - months} month
                    {monthsNeeded - months === 1 ? '' : 's'} past your date.
                  </span>
            )}
          </div>
        )}

        {error && <div className="banner error" style={{ marginBottom: '0.85rem' }}>{error}</div>}

        <button className="btn" onClick={save} disabled={!valid || busy}>
          {busy ? 'Saving…' : goal ? 'Save changes' : 'Add goal'}
        </button>
        <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.6rem' }}>
          <button className="btn btn-ghost" onClick={onCancel} disabled={busy}>Cancel</button>
          {goal && (
            <button className="btn btn-ghost" disabled={busy} onClick={async () => {
              if (!confirm(`Stop saving for "${goal.name}"?`)) return;
              setBusy(true);
              try { await archiveGoal(goal.id); onSaved(); }
              catch (err) { setError(err instanceof Error ? err.message : 'Could not remove.'); setBusy(false); }
            }}>
              Remove
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
