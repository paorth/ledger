// Proves the bank's reported balance wins for synced accounts, while manual
// accounts still come from the ledger.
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
const money = (c) => `$${(Number(c) / 100).toFixed(2)}`;

await db.exec(`
  create role anon nologin; create role authenticated nologin; create role service_role nologin;
  create schema if not exists auth;
  create table auth.users (id uuid primary key default gen_random_uuid(), email text,
    raw_user_meta_data jsonb default '{}'::jsonb);
  create function auth.uid() returns uuid language sql stable as $$
    select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid; $$;
`);

console.log('\n\x1b[1mApplying every migration\x1b[0m');
for (const f of readdirSync(DIR).filter((f) => f.endsWith('.sql') && !SUPABASE_ONLY.has(f)).sort()) {
  try { await db.exec(readFileSync(join(DIR, f), 'utf8')); ok(f); }
  catch (e) { bad(f, e.message); process.exit(1); }
}

const U = '11111111-1111-1111-1111-111111111111';
await db.exec(`insert into auth.users (id, email) values ('${U}', 'p@example.com')`);
await db.exec(`select set_config('request.jwt.claim.sub', '${U}', false)`);

const acct = async (n) =>
  (await db.query(`select id from public.accounts where user_id='${U}' and name='${n}'`)).rows[0].id;
const CARD = await acct('Credit Card');
const CASH = await acct('Cash');
const FOOD = (await db.query(`select id from public.categories where user_id='${U}' and name='Food'`)).rows[0].id;

// A synced card: ledger would say -$304.85, the bank says -$389.00.
await db.exec(`
  insert into public.sync_connections (id, user_id, provider)
    values ('aaaaaaaa-0000-0000-0000-000000000001', '${U}', 'simplefin');
  insert into public.sync_accounts
    (id, user_id, connection_id, external_id, account_id, reported_balance_cents, reported_at)
  values ('bbbbbbbb-0000-0000-0000-000000000001', '${U}',
          'aaaaaaaa-0000-0000-0000-000000000001', 'CITI-4144', '${CARD}', -38900, now());
  insert into public.transactions
    (user_id, account_id, category_id, type, amount_cents, occurred_on, description,
     source, sync_account_id, external_id, confirmed_at)
  values ('${U}', '${CARD}', '${FOOD}', 'expense', -30485, '2026-08-02', 'COSTCO',
          'imported', 'bbbbbbbb-0000-0000-0000-000000000001', 'T1', now());
`);

console.log('\n\x1b[1mSynced account — the bank wins\x1b[0m');
let b = (await db.query(`select * from public.account_balances where account_id='${CARD}'`)).rows[0];
Number(b.balance_cents) === -38900
  ? ok(`balance is the bank's ${money(b.balance_cents)}, not the ledger's`)
  : bad(`expected -38900, got ${b.balance_cents}`);
Number(b.ledger_balance_cents) === -30485
  ? ok(`ledger figure kept alongside for cross-checking (${money(b.ledger_balance_cents)})`)
  : bad(`ledger expected -30485, got ${b.ledger_balance_cents}`);
Number(b.drift_cents) === -8415
  ? ok(`drift surfaced: ${money(b.drift_cents)} of history the ledger is missing`)
  : bad(`drift expected -8415, got ${b.drift_cents}`);
b.is_synced === true ? ok('marked as synced') : bad(`is_synced was ${b.is_synced}`);

console.log('\n\x1b[1mManual account — still the ledger\x1b[0m');
await db.exec(`
  update public.accounts set opening_balance_cents = 20000 where id = '${CASH}';
  insert into public.transactions
    (user_id, account_id, category_id, type, amount_cents, occurred_on, description)
  values ('${U}', '${CASH}', '${FOOD}', 'expense', -5000, '2026-08-03', 'cash lunch');
`);
b = (await db.query(`select * from public.account_balances where account_id='${CASH}'`)).rows[0];
Number(b.balance_cents) === 15000
  ? ok(`unsynced account derives from the ledger (${money(b.balance_cents)})`)
  : bad(`expected 15000, got ${b.balance_cents}`);
b.is_synced === false ? ok('not marked as synced') : bad('wrongly marked synced');
Number(b.drift_cents) === 0 ? ok('no drift reported when there is no bank figure') : bad(`drift ${b.drift_cents}`);

console.log('\n\x1b[1mUnconfirmed still excluded from the ledger figure\x1b[0m');
await db.exec(`
  insert into public.transactions
    (user_id, account_id, category_id, type, amount_cents, occurred_on, description,
     source, sync_account_id, external_id)
  values ('${U}', '${CARD}', '${FOOD}', 'expense', -5500, '2026-08-04', 'PENDING BUY',
          'imported', 'bbbbbbbb-0000-0000-0000-000000000001', 'T2')`);
b = (await db.query(`select * from public.account_balances where account_id='${CARD}'`)).rows[0];
Number(b.ledger_balance_cents) === -30485
  ? ok('an unconfirmed charge does not move the ledger figure')
  : bad(`ledger moved to ${b.ledger_balance_cents}`);
Number(b.balance_cents) === -38900
  ? ok("and the headline stays the bank's number")
  : bad(`headline moved to ${b.balance_cents}`);
Number(b.unconfirmed_count) === 1 ? ok('1 item flagged unconfirmed') : bad(`count ${b.unconfirmed_count}`);

console.log('\n\x1b[1mStale feed override\x1b[0m');
// The feed says -389.00 as of now; the user says -414.58 a moment later.
await db.exec(`select public.set_account_balance('${CARD}'::uuid, -41458)`);
b = (await db.query(`select * from public.account_balances where account_id='${CARD}'`)).rows[0];
Number(b.balance_cents) === -41458
  ? ok(`a newer user-entered balance beats the feed (${money(b.balance_cents)})`)
  : bad(`expected -41458, got ${b.balance_cents}`);
b.balance_source === 'you' ? ok("source reads 'you'") : bad(`source was ${b.balance_source}`);

// Now the feed reports something NEWER — it should take over again on its own.
await db.exec(`
  update public.sync_accounts
     set reported_balance_cents = -50000, reported_at = now() + interval '1 minute'
   where account_id = '${CARD}'`);
b = (await db.query(`select * from public.account_balances where account_id='${CARD}'`)).rows[0];
Number(b.balance_cents) === -50000
  ? ok('and a fresher bank report takes precedence back automatically')
  : bad(`expected -50000, got ${b.balance_cents}`);
b.balance_source === 'bank' ? ok("source reads 'bank' again") : bad(`source was ${b.balance_source}`);

console.log('\n\x1b[1mCategory naming\x1b[0m');
// Same word, different kind — "Tips" as both a spending and an income category.
try {
  await db.exec(`insert into public.categories (user_id, name, kind, color)
                 values ('${U}', 'Tips', 'expense', '#fff')`);
  ok('the same name can exist for spending and income');
} catch (e) { bad('same name across kinds was rejected', e.message); }

// Hiding a category must free its name for reuse.
await db.exec(`update public.categories set archived = true
               where user_id='${U}' and name='Health'`);
try {
  await db.exec(`insert into public.categories (user_id, name, kind, color)
                 values ('${U}', 'Health', 'expense', '#fff')`);
  ok('a hidden name can be used again');
} catch (e) { bad('hidden name stayed reserved', e.message); }

// But two visible ones cannot collide, whatever the casing.
try {
  await db.exec(`insert into public.categories (user_id, name, kind, color)
                 values ('${U}', '  food  ', 'expense', '#fff')`);
  bad('a case/space variant of a visible category was ACCEPTED');
} catch { ok('"  food  " is rejected as a duplicate of "Food"'); }

console.log('\n\x1b[1mIsolation\x1b[0m');
await db.exec(`
  insert into auth.users (id, email) values ('22222222-2222-2222-2222-222222222222', 'b@e.com');
  create role app_user nologin;
  grant usage on schema public, auth to app_user;
  grant select, insert, update, delete on all tables in schema public to app_user;
  grant execute on all functions in schema public, auth to app_user;
`);
await db.exec(`set role app_user; select set_config('request.jwt.claim.sub','22222222-2222-2222-2222-222222222222',false);`);
// The second user has their OWN seeded accounts, so a non-zero count is
// correct. What matters is that none of them are Parker's.
const leak = await db.query(`
  select count(*)::int n from public.account_balances where account_id = '${CARD}'`);
Number(leak.rows[0].n) === 0
  ? ok("another user cannot see Parker's card, only their own accounts")
  : bad(`LEAK: Parker's account visible to another user`);
const mine = await db.query(`select count(*)::int n from public.account_balances`);
Number(mine.rows[0].n) === 4
  ? ok('and sees exactly their own 4 seeded accounts')
  : bad(`expected 4 own accounts, got ${mine.rows[0].n}`);

console.log(`\n\x1b[1m${pass} passed, ${fail} failed\x1b[0m\n`);
process.exit(fail ? 1 : 0);
