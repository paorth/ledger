// Applies all migrations and tests the budgeting ritual + savings goals:
// draft→confirm, carry-forward, goal contributions, income by source.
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

console.log('\n\x1b[1mApplying every migration in order\x1b[0m');
const files = readdirSync(DIR).filter((f) => f.endsWith('.sql') && !SUPABASE_ONLY.has(f)).sort();
for (const f of files) {
  try { await db.exec(readFileSync(join(DIR, f), 'utf8')); ok(f); }
  catch (e) { bad(f, e.message); process.exit(1); }
}

const U = '11111111-1111-1111-1111-111111111111';
await db.exec(`insert into auth.users (id, email) values ('${U}', 'parker@example.com')`);
await db.exec(`select set_config('request.jwt.claim.sub', '${U}', false)`);

const catId = async (n) =>
  (await db.query(`select id from public.categories where user_id='${U}' and name='${n}'`)).rows[0].id;
const RENT = await catId('Rent');
const FOOD = await catId('Food');
const acctId = async (n) =>
  (await db.query(`select id from public.accounts where user_id='${U}' and name='${n}'`)).rows[0].id;
const SAVINGS = await acctId('Savings');

// ── The monthly ritual ────────────────────────────────────────────────────
console.log('\n\x1b[1mStart of month\x1b[0m');
const july = (await db.query(`select public.start_month(2026, 7) as id`)).rows[0].id;
july ? ok('start_month creates July') : bad('no period returned');

const again = (await db.query(`select public.start_month(2026, 7) as id`)).rows[0].id;
again === july ? ok('calling it twice returns the same month, creates nothing new') : bad('duplicate period created');

await db.exec(`
  insert into public.budget_allocations (user_id, period_id, category_id, amount_cents) values
    ('${U}', '${july}', '${RENT}', 123750),
    ('${U}', '${july}', '${FOOD}', 60000)
  on conflict (period_id, category_id) do update set amount_cents = excluded.amount_cents;
`);

console.log('\n\x1b[1mConfirming the plan\x1b[0m');
await db.exec(`select public.confirm_month('${july}')`);
const confirmed = await db.query(`select status, confirmed_at from public.budget_periods where id='${july}'`);
confirmed.rows[0].status === 'confirmed' && confirmed.rows[0].confirmed_at
  ? ok('confirm_month sets status and timestamp together')
  : bad(`got status=${confirmed.rows[0].status}`);

await rejects('a period marked confirmed with no timestamp',
  `update public.budget_periods set confirmed_at = null where id='${july}'`);

console.log('\n\x1b[1mCarry-forward into the next month\x1b[0m');
const august = (await db.query(`select public.start_month(2026, 8) as id`)).rows[0].id;
const carried = await db.query(`
  select c.name, ba.amount_cents from public.budget_allocations ba
  join public.categories c on c.id = ba.category_id
  where ba.period_id = '${august}' order by c.name`);
const byName = Object.fromEntries(carried.rows.map((r) => [r.name, Number(r.amount_cents)]));
byName.Rent === 123750 && byName.Food === 60000
  ? ok('August pre-fills from the last CONFIRMED month')
  : bad(`August got ${JSON.stringify(byName)}`);

// Adjusting August must not reach back into July.
await db.exec(`
  update public.budget_allocations set amount_cents = 200000
  where period_id='${august}' and category_id='${RENT}'`);
const julyRent = await db.query(`
  select amount_cents from public.budget_allocations
  where period_id='${july}' and category_id='${RENT}'`);
Number(julyRent.rows[0].amount_cents) === 123750
  ? ok('editing August leaves the confirmed July untouched')
  : bad('July was mutated');

await db.exec(`select public.start_month(2026, 8)`);
const augCount = await db.query(`select count(*)::int n from public.budget_allocations where period_id='${august}'`);
Number(augCount.rows[0].n) === 2
  ? ok('re-running start_month does not duplicate or reset edited allocations')
  : bad(`August has ${augCount.rows[0].n} allocations, expected 2`);

// ── Savings goals ─────────────────────────────────────────────────────────
console.log('\n\x1b[1mSavings goals\x1b[0m');
await db.exec(`
  insert into public.savings_goals (id, user_id, name, target_cents, target_date, monthly_contribution_cents, funding_account_id)
  values ('cccccccc-0000-0000-0000-000000000001', '${U}', 'New bike', 120000, '2027-02-01', 15000, '${SAVINGS}')`);
const GOAL = "'cccccccc-0000-0000-0000-000000000001'";

// The goal was created after August already existed as a draft. It must join
// that open month rather than waiting for the next one.
const augContrib = await db.query(`
  select planned_cents from public.goal_contributions
  where period_id='${august}' and goal_id=${GOAL}`);
Number(augContrib.rows[0]?.planned_cents) === 15000
  ? ok('a goal created mid-month joins the month already in progress')
  : bad(`August contribution expected 15000, got ${augContrib.rows[0]?.planned_cents}`);

const julyContrib = await db.query(`
  select count(*)::int n from public.goal_contributions where period_id='${july}'`);
Number(julyContrib.rows[0].n) === 0
  ? ok('but it does NOT rewrite the already-confirmed July')
  : bad('a confirmed month was modified retroactively');

const sept = (await db.query(`select public.start_month(2026, 9) as id`)).rows[0].id;
const contrib = await db.query(`
  select planned_cents from public.goal_contributions
  where period_id='${sept}' and goal_id=${GOAL}`);
Number(contrib.rows[0]?.planned_cents) === 15000
  ? ok('and future months plan it at the slider value')
  : bad(`expected 15000 planned, got ${contrib.rows[0]?.planned_cents}`);

// Month-end adjustment: "either less amount saved or more amount saved".
await db.exec(`
  update public.goal_contributions set actual_cents = 9000
  where period_id='${sept}' and goal_id=${GOAL}`);
await db.exec(`
  update public.goal_contributions set actual_cents = 21000
  where period_id='${august}' and goal_id=${GOAL}`);

const prog = await db.query(`select * from public.goal_progress where goal_id=${GOAL}`);
const p = prog.rows[0];
Number(p.saved_cents) === 30000
  ? ok('progress sums actual contributions across months (30000)')
  : bad(`saved expected 30000, got ${p.saved_cents}`);
Number(p.remaining_cents) === 90000
  ? ok('remaining = target − saved (90000)')
  : bad(`remaining got ${p.remaining_cents}`);
Number(p.progress_ratio).toFixed(2) === '0.25'
  ? ok('progress ratio is 25%')
  : bad(`ratio got ${p.progress_ratio}`);
p.months_remaining !== null && Number(p.months_remaining) >= 0
  ? ok(`months_remaining computed (${p.months_remaining})`)
  : bad('months_remaining missing');

await rejects('a negative goal target', `
  insert into public.savings_goals (user_id, name, target_cents)
  values ('${U}', 'Bad goal', -500)`);
await rejects('a negative contribution', `
  update public.goal_contributions set actual_cents = -100 where goal_id=${GOAL}`);

// ── Income by source ──────────────────────────────────────────────────────
console.log('\n\x1b[1mIncome by job\x1b[0m');
await db.exec(`
  insert into public.income_sources (id, user_id, name) values
    ('dddddddd-0000-0000-0000-000000000001', '${U}', 'PH'),
    ('dddddddd-0000-0000-0000-000000000002', '${U}', 'LM')`);
const PAY = await catId('Paycheck');
const CHECKING = await acctId('Checking');

await db.exec(`
  insert into public.transactions
    (user_id, account_id, category_id, type, amount_cents, occurred_on, income_source_id) values
    ('${U}', '${CHECKING}', '${PAY}', 'income', 102620, '2026-08-02', 'dddddddd-0000-0000-0000-000000000001'),
    ('${U}', '${CHECKING}', '${PAY}', 'income', 48000,  '2026-08-16', 'dddddddd-0000-0000-0000-000000000002'),
    ('${U}', '${CHECKING}', '${PAY}', 'income', 51000,  '2026-08-30', 'dddddddd-0000-0000-0000-000000000001')`);

const byJob = await db.query(`
  select s.name, sum(t.amount_cents)::bigint total
  from public.transactions t join public.income_sources s on s.id = t.income_source_id
  where t.user_id='${U}' group by s.name order by s.name`);
const jobs = Object.fromEntries(byJob.rows.map((r) => [r.name, Number(r.total)]));
jobs.PH === 153620 && jobs.LM === 48000
  ? ok('income splits by job (PH 153620, LM 48000)')
  : bad(`got ${JSON.stringify(jobs)}`);

await rejects('tagging an EXPENSE with a job', `
  insert into public.transactions
    (user_id, account_id, category_id, type, amount_cents, occurred_on, income_source_id)
  values ('${U}', '${CHECKING}', '${FOOD}', 'expense', -5000, '2026-08-03', 'dddddddd-0000-0000-0000-000000000001')`);

// ── Period summary ────────────────────────────────────────────────────────
console.log('\n\x1b[1mMonth summary (drives "move this much from savings")\x1b[0m');
const sum = await db.query(`select * from public.period_summary where period_id='${august}'`);
const s = sum.rows[0];
Number(s.allocated_cents) === 260000
  ? ok('allocated total (260000)')
  : bad(`allocated got ${s.allocated_cents}`);
Number(s.goals_planned_cents) === 15000
  ? ok('goal contributions counted separately (15000)')
  : bad(`goals got ${s.goals_planned_cents}`);
Number(s.income_cents) === 201620
  ? ok('income for the month (201620)')
  : bad(`income got ${s.income_cents}`);

// ── RLS on the new tables ─────────────────────────────────────────────────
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

const otherGoals = await db.query(`select count(*)::int n from public.savings_goals`);
Number(otherGoals.rows[0].n) === 0
  ? ok("another user cannot see Parker's savings goals")
  : bad(`LEAK: saw ${otherGoals.rows[0].n} goals`);
const otherProgress = await db.query(`select count(*)::int n from public.goal_progress`);
Number(otherProgress.rows[0].n) === 0
  ? ok('goal_progress view respects RLS')
  : bad(`LEAK: view exposed ${otherProgress.rows[0].n} rows`);
await rejects("confirming someone else's month", `select public.confirm_month('${july}')`);

console.log(`\n\x1b[1m${pass} passed, ${fail} failed\x1b[0m\n`);
process.exit(fail ? 1 : 0);
