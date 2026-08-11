// Proves "nothing counts until confirmed": unconfirmed rows are invisible to
// balances, budgets, and net worth, while remaining visible as a pending total.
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

const FOOD = await cat('Food');
const PAY = await cat('Paycheck');
const CHECKING = await acct('Checking');
await db.exec(`update public.accounts set opening_balance_cents = 100000 where id='${CHECKING}'`);

// ── Typing a transaction confirms it ──────────────────────────────────────
console.log('\n\x1b[1mTyping a transaction is the confirmation\x1b[0m');
await db.exec(`
  insert into public.transactions
    (user_id, account_id, category_id, type, amount_cents, occurred_on, description)
  values ('${U}', '${CHECKING}', '${FOOD}', 'expense', -5000, '2026-08-05', 'cash lunch')`);
const manual = await db.query(`
  select source, confirmed_at from public.transactions where description='cash lunch'`);
manual.rows[0].source === 'manual' && manual.rows[0].confirmed_at !== null
  ? ok('a manually entered transaction is confirmed on the spot — never queued')
  : bad(`got source=${manual.rows[0].source}, confirmed_at=${manual.rows[0].confirmed_at}`);

let bal = await db.query(`select * from public.account_balances where account_id='${CHECKING}'`);
Number(bal.rows[0].balance_cents) === 95000
  ? ok(`balance reflects it immediately (${money(bal.rows[0].balance_cents)})`)
  : bad(`expected 95000, got ${bal.rows[0].balance_cents}`);

// ── Imported transactions do NOT count ────────────────────────────────────
console.log('\n\x1b[1mNothing the app produced counts until confirmed\x1b[0m');
await db.exec(`
  insert into public.sync_connections (id, user_id, provider)
    values ('aaaaaaaa-0000-0000-0000-000000000001', '${U}', 'simplefin');
  insert into public.sync_accounts (id, user_id, connection_id, external_id, account_id)
    values ('bbbbbbbb-0000-0000-0000-000000000001', '${U}',
            'aaaaaaaa-0000-0000-0000-000000000001', 'SFIN-1', '${CHECKING}');
  insert into public.transactions
    (user_id, account_id, category_id, type, amount_cents, occurred_on, description,
     source, sync_account_id, external_id)
  values ('${U}', '${CHECKING}', '${FOOD}', 'expense', -24627, '2026-08-06',
          'COSTCO WHSE', 'imported', 'bbbbbbbb-0000-0000-0000-000000000001', 'SFIN-TXN-1');
`);
const imported = await db.query(`select confirmed_at from public.transactions where description='COSTCO WHSE'`);
imported.rows[0].confirmed_at === null
  ? ok('an imported transaction starts unconfirmed')
  : bad('imported row was auto-confirmed');

bal = await db.query(`select * from public.account_balances where account_id='${CHECKING}'`);
Number(bal.rows[0].balance_cents) === 95000
  ? ok(`balance does NOT move (still ${money(bal.rows[0].balance_cents)})`)
  : bad(`balance changed to ${bal.rows[0].balance_cents}`);
Number(bal.rows[0].projected_balance_cents) === 70373
  ? ok(`but the projected balance shows the truth (${money(bal.rows[0].projected_balance_cents)})`)
  : bad(`projected expected 70373, got ${bal.rows[0].projected_balance_cents}`);
Number(bal.rows[0].unconfirmed_count) === 1
  ? ok('and the account reports 1 item waiting')
  : bad(`unconfirmed_count got ${bal.rows[0].unconfirmed_count}`);

// A derived row — the app inventing the other half of a transfer.
await db.exec(`
  insert into public.transactions
    (user_id, account_id, type, amount_cents, occurred_on, description,
     source, transfer_group_id)
  values ('${U}', '${CHECKING}', 'transfer', -30000, '2026-08-07',
          'Card payment (assumed)', 'derived', gen_random_uuid())`);
const derived = await db.query(`
  select source, confirmed_at from public.transactions where description like 'Card payment%'`);
derived.rows[0].source === 'derived' && derived.rows[0].confirmed_at === null
  ? ok('an app-invented row is marked derived and starts unconfirmed')
  : bad(`got ${JSON.stringify(derived.rows[0])}`);

// ── Budgets ignore unconfirmed spending ───────────────────────────────────
console.log('\n\x1b[1mBudgets ignore unconfirmed spending\x1b[0m');
const aug = (await db.query(`select public.start_month(2026, 8) as id`)).rows[0].id;
await db.exec(`
  insert into public.budget_allocations (user_id, period_id, category_id, amount_cents, mode)
  values ('${U}', '${aug}', '${FOOD}', 60000, 'fixed')
  on conflict (period_id, category_id) do update set amount_cents = 60000`);
const bs = await db.query(`
  select spent_cents, unconfirmed_spent_cents from public.budget_status
  where period_id='${aug}' and category_name='Food'`);
Number(bs.rows[0].spent_cents) === 5000
  ? ok(`Food spent counts only the confirmed ${money(bs.rows[0].spent_cents)}`)
  : bad(`spent expected 5000, got ${bs.rows[0].spent_cents}`);
Number(bs.rows[0].unconfirmed_spent_cents) === 24627
  ? ok(`with ${money(bs.rows[0].unconfirmed_spent_cents)} shown separately as unconfirmed`)
  : bad(`unconfirmed expected 24627, got ${bs.rows[0].unconfirmed_spent_cents}`);

// Unconfirmed income must not inflate the budget either.
await db.exec(`
  insert into public.transactions
    (user_id, account_id, category_id, type, amount_cents, occurred_on, description,
     source, sync_account_id, external_id)
  values ('${U}', '${CHECKING}', '${PAY}', 'income', 500000, '2026-08-03', 'BIG PAYCHECK',
          'imported', 'bbbbbbbb-0000-0000-0000-000000000001', 'SFIN-TXN-2')`);
const plan = await db.query(`select actual_income_cents from public.budget_plan where period_id='${aug}'`);
Number(plan.rows[0].actual_income_cents) === 0
  ? ok('unconfirmed income does not inflate what you can allocate')
  : bad(`actual income expected 0, got ${plan.rows[0].actual_income_cents}`);

// ── The pending summary ───────────────────────────────────────────────────
console.log('\n\x1b[1mThe pending total the dashboard shows\x1b[0m');
const ps = (await db.query(`select * from public.pending_summary where user_id='${U}'`)).rows[0];
Number(ps.pending_count) === 3 ? ok('3 items awaiting confirmation') : bad(`count got ${ps.pending_count}`);
Number(ps.pending_spending_cents) === 24627
  ? ok(`${money(ps.pending_spending_cents)} of unconfirmed spending`)
  : bad(`spending got ${ps.pending_spending_cents}`);
Number(ps.pending_imported_count) === 2 && Number(ps.pending_derived_count) === 1
  ? ok('split by origin: 2 imported, 1 app-derived')
  : bad(`got imported=${ps.pending_imported_count} derived=${ps.pending_derived_count}`);

// ── Confirming ────────────────────────────────────────────────────────────
console.log('\n\x1b[1mConfirming\x1b[0m');
const ids = await db.query(`
  select id from public.transactions where confirmed_at is null and type='expense'`);
const n = await db.query(`
  select public.confirm_transactions(array['${ids.rows[0].id}']::uuid[]) as n`);
Number(n.rows[0].n) === 1 ? ok('confirm_transactions approves the row') : bad(`returned ${n.rows[0].n}`);

bal = await db.query(`select * from public.account_balances where account_id='${CHECKING}'`);
Number(bal.rows[0].balance_cents) === 70373
  ? ok(`balance now includes it (${money(bal.rows[0].balance_cents)})`)
  : bad(`expected 70373, got ${bal.rows[0].balance_cents}`);

const again = await db.query(`
  select public.confirm_transactions(array['${ids.rows[0].id}']::uuid[]) as n`);
Number(again.rows[0].n) === 0
  ? ok('confirming twice is a no-op — it cannot double-count')
  : bad(`re-confirm affected ${again.rows[0].n} rows`);

const src = await db.query(`select source from public.transactions where id='${ids.rows[0].id}'`);
src.rows[0].source === 'imported'
  ? ok("and `source` survives confirmation — you can always tell what the app assumed")
  : bad(`source became ${src.rows[0].source}`);

console.log('\n\x1b[1mConstraints\x1b[0m');
await rejects('an imported row with no provider id', `
  insert into public.transactions
    (user_id, account_id, category_id, type, amount_cents, occurred_on, source)
  values ('${U}', '${CHECKING}', '${FOOD}', 'expense', -100, '2026-08-01', 'imported')`);
await rejects('a derived row carrying a provider id', `
  insert into public.transactions
    (user_id, account_id, category_id, type, amount_cents, occurred_on, source, external_id)
  values ('${U}', '${CHECKING}', '${FOOD}', 'expense', -100, '2026-08-01', 'derived', 'X')`);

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
const leak = await db.query(`select count(*)::int n from public.pending_summary`);
Number(leak.rows[0].n) === 0
  ? ok("another user sees none of Parker's pending items")
  : bad(`LEAK: ${leak.rows[0].n} rows`);
const stolen = await db.query(`
  select public.confirm_transactions(array['${ids.rows[1]?.id ?? ids.rows[0].id}']::uuid[]) as n`);
Number(stolen.rows[0].n) === 0
  ? ok("and cannot confirm Parker's transactions")
  : bad(`LEAK: confirmed ${stolen.rows[0].n} of his rows`);

console.log(`\n\x1b[1m${pass} passed, ${fail} failed\x1b[0m\n`);
process.exit(fail ? 1 : 0);
