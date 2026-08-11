import { getBalances, getBudget, getMonthTrend, getTransactions } from '../lib/db';
import { getPendingSummary } from '../lib/sync';
import { formatCents, formatCentsCompact } from '../lib/money';
import { navigate } from '../lib/router';
import { useAsync } from '../lib/useAsync';
import AnimatedNumber from '../components/AnimatedNumber';
import ArcMeter from '../components/ArcMeter';
import Sparkline from '../components/Sparkline';
import Icon from '../components/Icon';
import type { TrendPoint } from '../lib/db';

interface Props { userId: string; version: number }

/** Running total of spend across the month, for the trend line. */
function cumulativeSpend(transactions: TrendPoint[], daysInMonth: number): number[] {
  const perDay = new Array(daysInMonth).fill(0);
  for (const t of transactions) {
    if (t.type !== 'expense') continue;
    const day = Number(t.occurred_on.slice(8, 10));
    if (day >= 1 && day <= daysInMonth) perDay[day - 1] += Math.abs(t.amount_cents);
  }
  let running = 0;
  return perDay.map((v) => (running += v));
}


export default function Dashboard({ userId, version }: Props) {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth() + 1;

  const state = useAsync(async () => {
    const [balances, budget, recent, monthTx, pending] = await Promise.all([
      getBalances(),
      getBudget(userId, year, month),
      getTransactions({ limit: 6 }),
      getMonthTrend(year, month),
      getPendingSummary(),
    ]);
    return { balances, budget, recent, monthTx, pending };
  }, [userId, version, year, month]);

  if (state.loading) {
    return (
      <div className="screen">
        <div className="screen-head"><div><span className="eyebrow">Loading</span><h1>Overview</h1></div></div>
        <div className="skeleton" style={{ height: 132, borderRadius: 18 }} />
        <div className="skeleton" style={{ height: 96 }} />
        <div className="skeleton" style={{ height: 180 }} />
      </div>
    );
  }
  if (state.error) return <div className="screen"><div className="banner error">{state.error}</div></div>;
  if (!state.data) return null;

  const { balances, budget, recent, monthTx, pending } = state.data;

  const assets = balances.filter((a) => a.class === 'asset');
  const liabilities = balances.filter((a) => a.class === 'liability');
  const cash = assets.reduce((s, a) => s + a.balance_cents, 0);
  const owed = Math.abs(liabilities.reduce((s, a) => s + a.balance_cents, 0));

  const allocated = budget.rows.reduce((s, r) => s + r.allocated_cents, 0);
  const spent = budget.rows.reduce((s, r) => s + r.spent_cents, 0);
  const left = allocated - spent;
  const ratio = allocated > 0 ? spent / allocated : 0;

  const daysInMonth = new Date(year, month, 0).getDate();
  const dayOfMonth = now.getDate();
  const trend = cumulativeSpend(monthTx, daysInMonth).slice(0, dayOfMonth);

  // Pace: are we ahead of or behind an even burn for the month?
  const expectedByNow = allocated * (dayOfMonth / daysInMonth);
  const pace = allocated > 0 ? spent - expectedByNow : 0;

  const monthName = now.toLocaleString('en-US', { month: 'long' });
  const topCategories = [...budget.rows]
    .filter((r) => r.spent_cents > 0)
    .sort((a, b) => b.spent_cents - a.spent_cents)
    .slice(0, 4);

  return (
    <div className="screen">
      <div className="screen-head">
        <div>
          <span className="eyebrow">{monthName} {year}</span>
          <h1>Overview</h1>
        </div>
        <button className="btn btn-ghost btn-sm" onClick={() => navigate('settings')}
                aria-label="Settings"
                style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
          <Icon name="settings" size={15} /> Settings
        </button>
      </div>

      {/* Two numbers, nothing else. Parker: "I dont want it displayed as
          networth i just want two numbers: amount in accounts and amount owed."
          A blended net worth hides the thing he actually manages. */}
      <div className="hero rise" style={{ ['--i' as string]: 0 }}>
        <div style={{ display: 'flex', gap: '1.6rem', flexWrap: 'wrap' }}>
          <div style={{ flex: '1 1 auto', minWidth: 0 }}>
            <span className="eyebrow">In accounts</span>
            <AnimatedNumber cents={cash} className="amount mono" />
          </div>
          <div style={{ flex: '1 1 auto', minWidth: 0 }}>
            <span className="eyebrow">Owed</span>
            <AnimatedNumber cents={owed}
                            className={`amount mono ${owed > 0 ? 'negative' : ''}`} />
          </div>
        </div>

        <button className="btn btn-ghost" style={{ marginTop: '1rem' }}
                onClick={() => navigate('accounts')}>
          Account summary →
        </button>

        {pending && pending.pending_count > 0 && (
          <button
            onClick={() => navigate('ledger', { unconfirmed: '1' })}
            style={{
              marginTop: '0.6rem', width: '100%', textAlign: 'left', cursor: 'pointer',
              background: 'color-mix(in srgb, var(--warn) 10%, transparent)',
              border: '1px solid color-mix(in srgb, var(--warn) 32%, transparent)',
              borderRadius: '10px', padding: '0.6rem 0.7rem', color: 'inherit',
            }}
          >
            <span style={{ color: 'var(--warn)', fontWeight: 700 }}>*</span>{' '}
            <span className="mono" style={{ fontWeight: 650 }}>
              {formatCents(pending.pending_spending_cents)}
            </span>{' '}
            <span style={{ color: 'var(--muted)', fontSize: '0.8rem' }}>
              in {pending.pending_count} unconfirmed item{pending.pending_count === 1 ? '' : 's'}
            </span>
          </button>
        )}
      </div>

      {/* Budget: arc + trend side by side, not two more identical cards. */}
      <div className="card rise" style={{ ['--i' as string]: 2 }}>
        <div className="card-head">
          <h2>{monthName} budget</h2>
          <button className="btn btn-ghost btn-sm" onClick={() => navigate('budget')}>Manage</button>
        </div>

        {allocated === 0 ? (
          <p className="empty" style={{ padding: '0.6rem 0' }}>
            Nothing allocated for {monthName} yet.
          </p>
        ) : (
          <>
            <div style={{ display: 'flex', alignItems: 'center', gap: '1.1rem' }}>
              <ArcMeter
                ratio={ratio}
                label={`${Math.round(ratio * 100)}%`}
                sublabel={ratio > 1 ? 'over' : 'used'}
              />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div className="mono" style={{
                  fontSize: '1.35rem', fontWeight: 660, letterSpacing: '-0.03em',
                  color: left < 0 ? 'var(--neg)' : 'var(--text)',
                }}>
                  {left < 0 ? '−' : ''}{formatCents(Math.abs(left))}
                </div>
                <div style={{ color: 'var(--faint)', fontSize: '0.74rem', marginBottom: '0.5rem' }}>
                  {left < 0 ? 'over budget' : 'left to spend'} · day {dayOfMonth} of {daysInMonth}
                </div>
                {trend.length > 1 && (
                  <Sparkline values={trend} width={150} height={26}
                             color={ratio > 1 ? 'var(--neg)' : 'var(--accent)'} />
                )}
              </div>
            </div>

            {allocated > 0 && Math.abs(pace) > 1000 && (
              <p style={{
                margin: '0.85rem 0 0', fontSize: '0.76rem',
                color: pace > 0 ? 'var(--warn)' : 'var(--muted)',
              }}>
                {pace > 0
                  ? `Spending ${formatCentsCompact(pace)} faster than an even month.`
                  : `Running ${formatCentsCompact(-pace)} under an even pace.`}
              </p>
            )}
          </>
        )}
      </div>

      {topCategories.length > 0 && (
        <div className="card rise" style={{ ['--i' as string]: 2 }}>
          <div className="card-head"><h2>Where it went</h2></div>
          {topCategories.map((c, i) => {
            const pct = spent > 0 ? (c.spent_cents / spent) * 100 : 0;
            return (
              <div className="row" key={c.category_id} style={{ display: 'block', ['--i' as string]: i }}>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: '0.7rem' }}>
                  <span className="grow truncate" style={{ fontWeight: 520, fontSize: '0.9rem' }}>
                    {c.category_name}
                  </span>
                  <span className="mono" style={{ fontSize: '0.72rem', color: 'var(--faint)' }}>
                    {Math.round(pct)}%
                  </span>
                  <span className="amount mono">{formatCents(c.spent_cents)}</span>
                </div>
                <div className="meter">
                  <span style={{ width: `${pct}%`, background: c.color }} />
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div className="card rise" style={{ ['--i' as string]: 4 }}>
        <div className="card-head">
          <h2>Recent</h2>
          <button className="btn btn-ghost btn-sm" onClick={() => navigate('ledger')}>All</button>
        </div>
        {recent.length === 0 ? (
          <p className="empty" style={{ padding: '0.6rem 0' }}>
            Nothing logged yet. Tap <strong>Add</strong> to start.
          </p>
        ) : recent.map((t, i) => (
          <div className="row rise" key={t.id} style={{ ['--i' as string]: i + 5 }}>
            <div className="grow">
              <div className="title truncate">
                {t.description || t.type}
                {t.confirmed_at === null && (
                  <span style={{ color: 'var(--warn)', fontWeight: 700, marginLeft: '0.25rem' }}
                        title="Not confirmed — not counted yet">*</span>
                )}
              </div>
              <div className="sub">{t.occurred_on}</div>
            </div>
            <div className={`amount mono ${t.amount_cents > 0 ? 'positive' : ''}`}>
              {formatCents(t.amount_cents)}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
