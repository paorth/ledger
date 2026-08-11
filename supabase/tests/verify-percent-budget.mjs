// Proves the four-stage budget resolution: fixed → pool → percent-of-pool →
// percent-of-surplus, plus income basis and transfer rules.
import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

// 0007 needs pg_cron/pg_net, which are Supabase-provided and absent from
// PGlite. It contains scheduling infrastructure, not data rules, so skipping it
// here loses no coverage of the invariants these tests exist to protect.
const SUPABASE_ONLY = new Set(['0007_scheduled_sync.sql']);

const db = new PGlite();
let pass = 0, fail = 0;
const ok  = (m) => { pass++; console.log(`  \x1b[32m✓\x1b[0m ${m}`); };
const bad = (m, e) => { fail++; console.log(`  \x1b[31m✗\x1b[0m ${m}${e ? `\n      ${e}` : ''}`); };
async function rejects(label, sql) {
  try { await db.exec(sql); bad(`${label} — was ACCEPTED but should be rejected`); }
  catch { ok(`${label} — correctly rejected`); }
}
const money = (c) => `$${(Number(c) / 100).toFixed(2)}`;

await db.exec(`
  create role anon nologin; create role authenticated nologin; create role service_role nologin;
  create schema if not exists auth;
  create table auth.users (
    id uuid primary key default gen_random_uuid(), email text,
    raw_user_meta_data jsonb default '{}'::jsonb
  );
  create function auth.uid() returns uuid language sql stable as $$
    select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
  $$;
`);

console.log('\n\x1b[1mApplying every migration\x1b[0m');
for (const f of readdirSync(DIR).filter((f) => f.endsWith('.sql') && !SUPABASE_ONLY.has(f)).sort()) {
  try { await db.exec(readFileSync(join(DIR, f), 'utf8')); ok(f); }
  catch (e) { bad(f, e.message); process.exit(1); }
}

const U = '11111111-1111-1111-1111-111111111111';
await db.exec(`insert into auth.users (id, email) values ('${U}', 'parker@example.com')`);
await db.exec(`select set_config('request.jwt.claim.sub', '${U}', false)`);

const cat = async (n) =>
  (await db.query(`select id from public.categories where user_id='${U}' and name='${n}'`)).rows[0].id;
const acct = async (n) =>
  (await db.query(`select id from public.accounts where user_id='${U}' and name='${n}'`)).rows[0].id;

const RENT = await cat('Rent');
const UTIL = await cat('Utilities');
const TRANSPORT = await cat('Transportation');
const PERSONAL = await cat('Personal');
const INVEST = await cat('Investments');
const PAY = await cat('Paycheck');
const CHECKING = await acct('Checking');
const CARD = await acct('Credit Card');
const SAVINGS = await acct('Savings');

// ── Two jobs with weekly estimates ────────────────────────────────────────
console.log('\n\x1b[1mIncome forecasting from weekly estimates\x1b[0m');
await db.exec(`
  insert into public.income_sources (id, user_id, name, weekly_estimate_cents) values
    ('dddddddd-0000-0000-0000-000000000001', '${U}', 'PH', 60000),
    ('dddddddd-0000-0000-0000-000000000002', '${U}', 'LM', 40000)`);

// September 2026 has 30 days → 30/7 ≈ 4.2857 weeks.
const sept = (await db.query(`select public.start_month(2026, 9) as id`)).rows[0].id;
const fc = await db.query(`
  select s.name, f.predicted_cents from public.income_forecasts f
  join public.income_sources s on s.id = f.income_source_id
  where f.period_id = '${sept}' order by s.name`);
const byJob = Object.fromEntries(fc.rows.map((r) => [r.name, Number(r.predicted_cents)]));
// 60000 * 30/7 = 257142.857 → 257143;  40000 * 30/7 = 171428.57 → 171429
byJob.PH === 257143 && byJob.LM === 171429
  ? ok(`weekly estimates scale by real month length (PH ${money(byJob.PH)}, LM ${money(byJob.LM)})`)
  : bad(`got ${JSON.stringify(byJob)}`);

// ── The four stages, with round numbers so the math is checkable by hand ──
console.log('\n\x1b[1mFour-stage resolution\x1b[0m');
// Force a clean $3,000 prediction.
await db.exec(`
  update public.income_forecasts set predicted_cents = 200000
    where period_id='${sept}' and income_source_id='dddddddd-0000-0000-0000-000000000001';
  update public.income_forecasts set predicted_cents = 100000
    where period_id='${sept}' and income_source_id='dddddddd-0000-0000-0000-000000000002';
`);

// Stage 1: fixed — rent 1200, utilities 100 → 1300
await db.exec(`
  insert into public.budget_allocations (user_id, period_id, category_id, amount_cents, mode) values
    ('${U}', '${sept}', '${RENT}', 120000, 'fixed'),
    ('${U}', '${sept}', '${UTIL}', 10000,  'fixed')
  on conflict (period_id, category_id) do update
    set amount_cents = excluded.amount_cents, mode = excluded.mode, percent_bps = null;
`);
// Stage 3: percent of pool — transport 5%, personal 10%
await db.exec(`
  insert into public.budget_allocations (user_id, period_id, category_id, amount_cents, mode, percent_bps) values
    ('${U}', '${sept}', '${TRANSPORT}', 0, 'percent_of_pool', 500),
    ('${U}', '${sept}', '${PERSONAL}',  0, 'percent_of_pool', 1000)
  on conflict (period_id, category_id) do update
    set mode = excluded.mode, percent_bps = excluded.percent_bps, amount_cents = 0;
`);
// Stage 4: percent of surplus — investments 20% of what's left
await db.exec(`
  insert into public.budget_allocations (user_id, period_id, category_id, amount_cents, mode, percent_bps) values
    ('${U}', '${sept}', '${INVEST}', 0, 'percent_of_surplus', 2000)
  on conflict (period_id, category_id) do update
    set mode = excluded.mode, percent_bps = excluded.percent_bps, amount_cents = 0;
`);

const plan = (await db.query(`select * from public.budget_plan where period_id='${sept}'`)).rows[0];
Number(plan.effective_income_cents) === 300000
  ? ok(`effective income ${money(plan.effective_income_cents)}`)
  : bad(`income expected 300000, got ${plan.effective_income_cents}`);
Number(plan.fixed_cents) === 130000
  ? ok(`stage 1 — fixed off the top ${money(plan.fixed_cents)}`)
  : bad(`fixed expected 130000, got ${plan.fixed_cents}`);
Number(plan.pool_cents) === 170000
  ? ok(`stage 2 — pool = income − fixed = ${money(plan.pool_cents)}`)
  : bad(`pool expected 170000, got ${plan.pool_cents}`);
// 5% + 10% of 170000 = 8500 + 17000 = 25500
Number(plan.tier1_cents) === 25500
  ? ok(`stage 3 — percentages of pool total ${money(plan.tier1_cents)}`)
  : bad(`tier1 expected 25500, got ${plan.tier1_cents}`);
Number(plan.surplus_cents) === 144500
  ? ok(`stage 4 — surplus = pool − percentages = ${money(plan.surplus_cents)}`)
  : bad(`surplus expected 144500, got ${plan.surplus_cents}`);

const resolved = await db.query(`
  select category_name, mode, resolved_cents from public.allocation_resolved
  where period_id='${sept}' order by category_name`);
const R = Object.fromEntries(resolved.rows.map((r) => [r.category_name, Number(r.resolved_cents)]));
R.Rent === 120000 ? ok(`Rent resolves to its fixed ${money(R.Rent)}`) : bad(`Rent got ${R.Rent}`);
R.Transportation === 8500
  ? ok(`Transportation 5% of pool = ${money(R.Transportation)}`)
  : bad(`Transportation expected 8500, got ${R.Transportation}`);
R.Personal === 17000
  ? ok(`Personal 10% of pool = ${money(R.Personal)}`)
  : bad(`Personal expected 17000, got ${R.Personal}`);
// 20% of the 144500 surplus = 28900
R.Investments === 28900
  ? ok(`Investments 20% of SURPLUS = ${money(R.Investments)} ("if there's extra money")`)
  : bad(`Investments expected 28900, got ${R.Investments}`);

// ── Income basis ──────────────────────────────────────────────────────────
console.log('\n\x1b[1mPrediction vs actual\x1b[0m');
await db.exec(`
  insert into public.transactions
    (user_id, account_id, category_id, type, amount_cents, occurred_on, income_source_id)
  values ('${U}', '${CHECKING}', '${PAY}', 'income', 350000, '2026-09-15',
          'dddddddd-0000-0000-0000-000000000001')`);

let p = (await db.query(`select * from public.budget_plan where period_id='${sept}'`)).rows[0];
Number(p.effective_income_cents) === 350000
  ? ok('a better-than-forecast month raises the budget (actual beats prediction)')
  : bad(`expected 350000, got ${p.effective_income_cents}`);

await db.exec(`update public.budget_periods set income_basis='predicted' where id='${sept}'`);
p = (await db.query(`select * from public.budget_plan where period_id='${sept}'`)).rows[0];
Number(p.effective_income_cents) === 300000
  ? ok("basis 'predicted' ignores actual earnings entirely")
  : bad(`expected 300000, got ${p.effective_income_cents}`);

await db.exec(`update public.budget_periods set income_basis='actual' where id='${sept}'`);
p = (await db.query(`select * from public.budget_plan where period_id='${sept}'`)).rows[0];
Number(p.effective_income_cents) === 350000
  ? ok("basis 'actual' uses only money actually received")
  : bad(`expected 350000, got ${p.effective_income_cents}`);
await db.exec(`update public.budget_periods set income_basis='greatest' where id='${sept}'`);

console.log('\n\x1b[1mThe budget can never exceed income\x1b[0m');
// A lean month: fixed alone exceeds income. Pool must floor at zero, not go
// negative and hand out phantom percentage money.
const oct = (await db.query(`select public.start_month(2026, 10) as id`)).rows[0].id;
await db.exec(`
  update public.income_forecasts set predicted_cents = 50000 where period_id='${oct}';
  insert into public.budget_allocations (user_id, period_id, category_id, amount_cents, mode)
  values ('${U}', '${oct}', '${RENT}', 120000, 'fixed')
  on conflict (period_id, category_id) do update set amount_cents = 120000, mode='fixed', percent_bps=null;
  insert into public.budget_allocations (user_id, period_id, category_id, amount_cents, mode, percent_bps)
  values ('${U}', '${oct}', '${PERSONAL}', 0, 'percent_of_pool', 5000)
  on conflict (period_id, category_id) do update set mode='percent_of_pool', percent_bps=5000, amount_cents=0;
`);
const lean = (await db.query(`select * from public.budget_plan where period_id='${oct}'`)).rows[0];
Number(lean.pool_cents) === 0
  ? ok('when fixed costs exceed income, the pool floors at $0 (never negative)')
  : bad(`pool expected 0, got ${lean.pool_cents}`);
const leanPersonal = await db.query(`
  select resolved_cents from public.allocation_resolved
  where period_id='${oct}' and category_name='Personal'`);
Number(leanPersonal.rows[0].resolved_cents) === 0
  ? ok('and percentage categories resolve to $0 rather than inventing money')
  : bad(`Personal expected 0, got ${leanPersonal.rows[0].resolved_cents}`);

// ── Goals funded from surplus ─────────────────────────────────────────────
console.log('\n\x1b[1mGoals funded from surplus\x1b[0m');
await db.exec(`
  insert into public.savings_goals
    (id, user_id, name, target_cents, funding_mode, surplus_percent_bps, monthly_contribution_cents)
  values ('cccccccc-0000-0000-0000-000000000009', '${U}', 'New bike', 120000,
          'percent_of_surplus', 500, 0)`);
const gcr = await db.query(`
  select resolved_planned_cents from public.goal_contribution_resolved
  where period_id='${sept}' and goal_id='cccccccc-0000-0000-0000-000000000009'`);
// Surplus with actual income 350000: pool 220000, tier1 15% = 33000, surplus 187000; 5% = 9350
Number(gcr.rows[0]?.resolved_planned_cents) === 9350
  ? ok(`bike goal takes 5% of surplus = ${money(gcr.rows[0].resolved_planned_cents)}`)
  : bad(`expected 9350, got ${gcr.rows[0]?.resolved_planned_cents}`);

console.log('\n\x1b[1mConstraints\x1b[0m');
await rejects('a fixed allocation carrying a percentage', `
  insert into public.budget_allocations (user_id, period_id, category_id, amount_cents, mode, percent_bps)
  values ('${U}', '${sept}', '${PAY}', 100, 'fixed', 500)`);
await rejects('a percent allocation with no percentage', `
  insert into public.budget_allocations (user_id, period_id, category_id, amount_cents, mode)
  values ('${U}', '${sept}', '${PAY}', 0, 'percent_of_pool')`);
await rejects('a percentage above 100%', `
  insert into public.budget_allocations (user_id, period_id, category_id, amount_cents, mode, percent_bps)
  values ('${U}', '${sept}', '${PAY}', 0, 'percent_of_pool', 10001)`);

// ── Transfer rules ────────────────────────────────────────────────────────
console.log('\n\x1b[1mTransfer rules ("credit cards paid via BMO checking")\x1b[0m');
await db.exec(`
  insert into public.transfer_rules
    (user_id, name, trigger_account_id, trigger_direction, counterpart_account_id, min_amount_cents)
  values ('${U}', 'Credit cards paid via checking', '${CARD}', 'inflow', '${CHECKING}', 1000)`);
const tr = await db.query(`select count(*)::int n from public.transfer_rules where user_id='${U}'`);
Number(tr.rows[0].n) === 1 ? ok('rule stored') : bad('rule missing');

await rejects('a rule transferring an account to itself', `
  insert into public.transfer_rules (user_id, name, trigger_account_id, counterpart_account_id)
  values ('${U}', 'Nonsense', '${CARD}', '${CARD}')`);

// ── Isolation ─────────────────────────────────────────────────────────────
console.log('\n\x1b[1mIsolation\x1b[0m');
await db.exec(`
  insert into auth.users (id, email) values ('22222222-2222-2222-2222-222222222222', 'b@example.com');
  create role app_user nologin;
  grant usage on schema public, auth to app_user;
  grant select, insert, update, delete on all tables in schema public to app_user;
  grant execute on all functions in schema public to app_user;
  grant execute on all functions in schema auth to app_user;
`);
await db.exec(`set role app_user; select set_config('request.jwt.claim.sub', '22222222-2222-2222-2222-222222222222', false);`);
const leakPlan = await db.query(`select count(*)::int n from public.budget_plan`);
Number(leakPlan.rows[0].n) === 0
  ? ok("another user sees none of Parker's budget plan")
  : bad(`LEAK: ${leakPlan.rows[0].n} rows visible`);
const leakRules = await db.query(`select count(*)::int n from public.transfer_rules`);
Number(leakRules.rows[0].n) === 0
  ? ok('nor his transfer rules')
  : bad(`LEAK: ${leakRules.rows[0].n} rules visible`);

console.log(`\n\x1b[1m${pass} passed, ${fail} failed\x1b[0m\n`);
process.exit(fail ? 1 : 0);
