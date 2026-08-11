// Runs the real migration inside Postgres (WASM) and smoke-tests the invariants
// that docs/SPEC.md claims: sign convention, derived balances, budget math, and RLS.
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const MIGRATION = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations', '0001_init.sql');

const db = new PGlite();
let pass = 0, fail = 0;

const ok   = (m) => { pass++; console.log(`  \x1b[32m✓\x1b[0m ${m}`); };
const bad  = (m, e) => { fail++; console.log(`  \x1b[31m✗\x1b[0m ${m}${e ? `\n      ${e}` : ''}`); };

async function rejects(label, sql) {
  try { await db.exec(sql); bad(`${label} — was ACCEPTED but should be rejected`); }
  catch { ok(`${label} — correctly rejected`); }
}
async function accepts(label, sql) {
  try { await db.exec(sql); ok(label); }
  catch (e) { bad(label, e.message); }
}

// ── Stub the pieces Supabase provides ────────────────────────────────────
await db.exec(`
  create schema if not exists auth;
  create table auth.users (
    id uuid primary key default gen_random_uuid(),
    email text,
    raw_user_meta_data jsonb default '{}'::jsonb
  );
  create function auth.uid() returns uuid language sql stable as $$
    select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
  $$;
`);

console.log('\n\x1b[1mApplying migration\x1b[0m');
try {
  await db.exec(readFileSync(MIGRATION, 'utf8'));
  ok('0001_init.sql applied without error');
} catch (e) {
  bad('migration failed', e.message);
  console.log('\nAborting — nothing else can be tested.\n');
  process.exit(1);
}

// ── Signup seeding ───────────────────────────────────────────────────────
console.log('\n\x1b[1mNew-user seeding\x1b[0m');
await db.exec(`
  insert into auth.users (id, email) values
    ('11111111-1111-1111-1111-111111111111', 'parker@example.com'),
    ('22222222-2222-2222-2222-222222222222', 'brother@example.com');
`);
const seed = await db.query(`
  select
    (select count(*) from public.profiles)                                              as profiles,
    (select count(*) from public.accounts   where user_id = '11111111-1111-1111-1111-111111111111') as accts,
    (select count(*) from public.categories where user_id = '11111111-1111-1111-1111-111111111111') as cats
`);
const s = seed.rows[0];
Number(s.profiles) === 2 ? ok('both signups created a profile') : bad(`expected 2 profiles, got ${s.profiles}`);
Number(s.accts) === 4 ? ok('seeded 4 template accounts') : bad(`expected 4 accounts, got ${s.accts}`);
Number(s.cats) === 11 ? ok('seeded 11 template categories') : bad(`expected 11 categories, got ${s.cats}`);

// Handles for later inserts
const A = (await db.query(`select id from public.accounts where user_id='11111111-1111-1111-1111-111111111111' and name='Checking'`)).rows[0].id;
const CARD = (await db.query(`select id from public.accounts where user_id='11111111-1111-1111-1111-111111111111' and name='Credit Card'`)).rows[0].id;
const FOOD = (await db.query(`select id from public.categories where user_id='11111111-1111-1111-1111-111111111111' and name='Food'`)).rows[0].id;
const PAY  = (await db.query(`select id from public.categories where user_id='11111111-1111-1111-1111-111111111111' and name='Paycheck'`)).rows[0].id;
const U1 = `'11111111-1111-1111-1111-111111111111'`;

// ── Sign convention enforcement ──────────────────────────────────────────
console.log('\n\x1b[1mSign convention (the rule that keeps the ledger honest)\x1b[0m');
await rejects('expense with a POSITIVE amount',
  `insert into public.transactions (user_id, account_id, category_id, type, amount_cents, occurred_on)
   values (${U1}, '${A}', '${FOOD}', 'expense', 5000, '2026-08-01')`);
await rejects('income with a NEGATIVE amount',
  `insert into public.transactions (user_id, account_id, category_id, type, amount_cents, occurred_on)
   values (${U1}, '${A}', '${PAY}', 'income', -5000, '2026-08-01')`);
await rejects('zero-amount transaction',
  `insert into public.transactions (user_id, account_id, category_id, type, amount_cents, occurred_on)
   values (${U1}, '${A}', '${FOOD}', 'expense', 0, '2026-08-01')`);
await rejects('expense with NO category',
  `insert into public.transactions (user_id, account_id, type, amount_cents, occurred_on)
   values (${U1}, '${A}', 'expense', -5000, '2026-08-01')`);
await rejects('transfer carrying a category',
  `insert into public.transactions (user_id, account_id, category_id, type, amount_cents, occurred_on, transfer_group_id)
   values (${U1}, '${A}', '${FOOD}', 'transfer', -5000, '2026-08-01', gen_random_uuid())`);
await rejects('transfer with no transfer_group_id',
  `insert into public.transactions (user_id, account_id, type, amount_cents, occurred_on)
   values (${U1}, '${A}', 'transfer', -5000, '2026-08-01')`);
await accepts('a normal expense',
  `insert into public.transactions (user_id, account_id, category_id, type, amount_cents, occurred_on, description)
   values (${U1}, '${A}', '${FOOD}', 'expense', -24627, '2026-08-01', 'Costco Run')`);
await accepts('a normal paycheck',
  `insert into public.transactions (user_id, account_id, category_id, type, amount_cents, occurred_on, description)
   values (${U1}, '${A}', '${PAY}', 'income', 102620, '2026-08-02', 'LM Paycheck')`);
await accepts('a credit-card purchase',
  `insert into public.transactions (user_id, account_id, category_id, type, amount_cents, occurred_on, description)
   values (${U1}, '${CARD}', '${FOOD}', 'expense', -18076, '2026-08-02', 'Costco quick run')`);

// ── Derived balances ─────────────────────────────────────────────────────
console.log('\n\x1b[1mDerived balances and net worth\x1b[0m');
await db.exec(`update public.accounts set opening_balance_cents = 50000 where id = '${A}'`);
const bal = await db.query(`select name, balance_cents, class from public.account_balances where user_id = ${U1} order by name`);
const byName = Object.fromEntries(bal.rows.map(r => [r.name, r]));
// 50000 opening - 24627 costco + 102620 paycheck = 127993
Number(byName.Checking.balance_cents) === 127993
  ? ok('checking balance = opening + ledger (127993)')
  : bad(`checking expected 127993, got ${byName.Checking.balance_cents}`);
Number(byName['Credit Card'].balance_cents) === -18076
  ? ok('credit card carries a negative balance (money owed)')
  : bad(`card expected -18076, got ${byName['Credit Card'].balance_cents}`);
byName['Credit Card'].class === 'liability'
  ? ok('credit card classified as liability')
  : bad(`card class was ${byName['Credit Card'].class}`);
const nw = await db.query(`select sum(balance_cents)::bigint as net from public.account_balances where user_id = ${U1}`);
Number(nw.rows[0].net) === 109917
  ? ok('net worth = plain sum of balances, liabilities self-subtracting (109917)')
  : bad(`net worth expected 109917, got ${nw.rows[0].net}`);

// ── Transfers must not read as spending ──────────────────────────────────
console.log('\n\x1b[1mTransfers are not spending\x1b[0m');
await db.exec(`
  insert into public.budget_periods (user_id, year, month) values (${U1}, 2026, 8);
  insert into public.budget_allocations (user_id, period_id, category_id, amount_cents)
  select ${U1}, id, '${FOOD}', 60000 from public.budget_periods where user_id = ${U1};
`);
const before = await db.query(`select spent_cents from public.budget_status where user_id=${U1} and category_name='Food'`);
await db.exec(`
  with g as (select gen_random_uuid() as id)
  insert into public.transactions (user_id, account_id, type, amount_cents, occurred_on, transfer_group_id)
  select ${U1}::uuid, '${A}'::uuid, 'transfer', -20000, '2026-08-03'::date, g.id from g
  union all
  select ${U1}::uuid, '${CARD}'::uuid, 'transfer', 20000, '2026-08-03'::date, g.id from g;
`);
const after = await db.query(`select spent_cents from public.budget_status where user_id=${U1} and category_name='Food'`);
Number(before.rows[0].spent_cents) === Number(after.rows[0].spent_cents)
  ? ok('paying the credit card did not increase Food spending')
  : bad(`spent changed from ${before.rows[0].spent_cents} to ${after.rows[0].spent_cents}`);

// ── Budget math ──────────────────────────────────────────────────────────
console.log('\n\x1b[1mBudget math\x1b[0m');
const bs = await db.query(`select * from public.budget_status where user_id=${U1} and category_name='Food'`);
const f = bs.rows[0];
// Food: 24627 (checking) + 18076 (card) = 42703 spent against 60000 allocated
Number(f.spent_cents) === 42703 ? ok('spent is positive and sums across accounts (42703)') : bad(`spent expected 42703, got ${f.spent_cents}`);
Number(f.allocated_cents) === 60000 ? ok('allocated reads through (60000)') : bad(`allocated got ${f.allocated_cents}`);
Number(f.remaining_cents) === 17297 ? ok('remaining = allocated − spent (17297)') : bad(`remaining expected 17297, got ${f.remaining_cents}`);
Number(f.transaction_count) === 2 ? ok('transaction count = 2') : bad(`count got ${f.transaction_count}`);

// ── Row-level security ───────────────────────────────────────────────────
console.log('\n\x1b[1mRow-level security (the real protection)\x1b[0m');
await db.exec(`
  insert into public.transactions (user_id, account_id, category_id, type, amount_cents, occurred_on, description)
  select '22222222-2222-2222-2222-222222222222', a.id, c.id, 'expense', -999900, '2026-08-01', 'BROTHER SECRET'
  from public.accounts a, public.categories c
  where a.user_id='22222222-2222-2222-2222-222222222222' and a.name='Checking'
    and c.user_id='22222222-2222-2222-2222-222222222222' and c.name='Food';

  create role app_user nologin;
  grant usage on schema public, auth to app_user;
  grant select, insert, update, delete on all tables in schema public to app_user;
  grant execute on all functions in schema auth to app_user;
`);
await db.exec(`set role app_user; select set_config('request.jwt.claim.sub', '11111111-1111-1111-1111-111111111111', false);`);
const mine = await db.query(`select count(*)::int as n from public.transactions`);
Number(mine.rows[0].n) === 5
  ? ok("as Parker: sees only his own 5 transactions, not his brother's")
  : bad(`expected 5 visible rows, got ${mine.rows[0].n}`);
const secret = await db.query(`select count(*)::int as n from public.transactions where description = 'BROTHER SECRET'`);
Number(secret.rows[0].n) === 0
  ? ok("brother's transaction is invisible even when queried by name")
  : bad(`LEAK: brother's row was visible`);
const viewLeak = await db.query(`select count(*)::int as n from public.account_balances`);
Number(viewLeak.rows[0].n) === 4
  ? ok('account_balances view respects RLS (security_invoker works)')
  : bad(`view exposed ${viewLeak.rows[0].n} accounts, expected 4`);
await rejects("writing a row under another user's id",
  `insert into public.transactions (user_id, account_id, category_id, type, amount_cents, occurred_on)
   values ('22222222-2222-2222-2222-222222222222', '${A}', '${FOOD}', 'expense', -100, '2026-08-01')`);

console.log(`\n\x1b[1m${pass} passed, ${fail} failed\x1b[0m\n`);
process.exit(fail ? 1 : 0);
