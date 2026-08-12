/**
 * The transfer-rule writes the sync function performs, checked against the real
 * constraints. The planning logic is unit-tested in _shared/transfers.test.ts;
 * this proves the database accepts the rows that logic decides to write.
 */
import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DIR = join(root, 'supabase', 'migrations');
let pass = 0, fail = 0;
const ok = (label, cond, extra) => {
  if (cond) { console.log(`  \x1b[32m✓\x1b[0m ${label}`); pass++; }
  else { console.log(`  \x1b[31m✗ ${label}\x1b[0m`, extra ?? ''); fail++; }
};

const db = new PGlite();
await db.exec(`
  create role anon nologin; create role authenticated nologin; create role service_role nologin;
  create schema if not exists auth;
  create table auth.users (id uuid primary key default gen_random_uuid(), email text,
    raw_user_meta_data jsonb default '{}'::jsonb);
  create function auth.uid() returns uuid language sql stable as $$
    select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid; $$;
`);
for (const f of readdirSync(DIR).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort()) {
  if (f.startsWith('0007')) continue;
  await db.exec(readFileSync(join(DIR, f), 'utf8'));
}

const u = randomUUID();
await db.query(`insert into auth.users (id, email) values ($1, 'p@example.com')`, [u]);
const accs = await db.query(
  `select id, name from public.accounts where user_id=$1 order by name`, [u]);
const card = accs.rows.find((a) => /credit/i.test(a.name)) ?? accs.rows[0];
const checking = accs.rows.find((a) => /checking/i.test(a.name)) ?? accs.rows[1];

console.log('\n\x1b[1mA transfer rule can be stored\x1b[0m');
const rule = await db.query(
  `insert into public.transfer_rules
     (user_id, name, trigger_account_id, trigger_direction, counterpart_account_id, min_amount_cents)
   values ($1,'Card paid from checking',$2,'inflow',$3,1000) returning id`,
  [u, card.id, checking.id]);
ok('rule saved', rule.rows.length === 1);

try {
  await db.query(
    `insert into public.transfer_rules
       (user_id, name, trigger_account_id, counterpart_account_id)
     values ($1,'self',$2,$2)`, [u, card.id]);
  ok('a rule pointing an account at itself is rejected', false);
} catch { ok('a rule pointing an account at itself is rejected', true); }

console.log('\n\x1b[1mThe two halves the sync writes are accepted\x1b[0m');
const group = randomUUID();
// The imported side, converted to a transfer.
const trig = await db.query(
  `insert into public.transactions
     (user_id, account_id, category_id, type, amount_cents, occurred_on, description,
      source, sync_account_id, external_id, transfer_group_id)
   values ($1,$2,null,'transfer',20000,'2026-08-10','PAYMENT THANK YOU','manual',null,null,$3)
   returning id`, [u, card.id, group]);
ok('the card side stores as a transfer with no category', trig.rows.length === 1);

const mirror = await db.query(
  `insert into public.transactions
     (user_id, account_id, category_id, type, amount_cents, occurred_on, description,
      source, transfer_group_id)
   values ($1,$2,null,'transfer',-20000,'2026-08-10','PAYMENT THANK YOU','derived',$3)
   returning id, confirmed_at`, [u, checking.id, group]);
ok("the invented side stores as source='derived'", mirror.rows.length === 1);
ok('and lands UNCONFIRMED, like everything the app invents',
   mirror.rows[0].confirmed_at === null);

try {
  const cat = (await db.query(
    `select id from public.categories where user_id=$1 and kind='expense' limit 1`, [u])).rows[0].id;
  await db.query(
    `insert into public.transactions
       (user_id, account_id, category_id, type, amount_cents, occurred_on, source, transfer_group_id)
     values ($1,$2,$3,'transfer',-500,'2026-08-10','derived',$4)`, [u, checking.id, cat, group]);
  ok('a transfer carrying a category is rejected', false);
} catch { ok('a transfer carrying a category is rejected', true); }

try {
  await db.query(
    `insert into public.transactions
       (user_id, account_id, type, amount_cents, occurred_on, source, external_id)
     values ($1,$2,'transfer',-500,'2026-08-10','derived','x')`, [u, checking.id]);
  ok("a 'derived' row claiming a provider id is rejected", false);
} catch { ok("a 'derived' row claiming a provider id is rejected", true); }

console.log('\n\x1b[1mA transfer is not spending, and does not count until confirmed\x1b[0m');
const status = await db.query(
  `select coalesce(sum(spent_cents),0)::bigint spent
     from public.budget_status where user_id=$1 and year=2026 and month=8`, [u]);
ok('neither half touches the budget', Number(status.rows[0].spent) === 0,
   status.rows[0]);

const bal = await db.query(
  `select balance_cents, unconfirmed_cents from public.account_balances
    where account_id=$1`, [checking.id]);
ok('the invented side stays out of the balance',
   Number(bal.rows[0].balance_cents) === 0, bal.rows[0]);
ok('but is visible as unconfirmed',
   Number(bal.rows[0].unconfirmed_cents) === -20000, bal.rows[0]);

await db.query(`update public.transactions set confirmed_at = now() where transfer_group_id = $1`, [group]);
const after = await db.query(
  `select balance_cents from public.account_balances where account_id=$1`, [checking.id]);
ok('once confirmed, it moves the balance',
   Number(after.rows[0].balance_cents) === -20000, after.rows[0]);

const stillZero = await db.query(
  `select coalesce(sum(spent_cents),0)::bigint spent
     from public.budget_status where user_id=$1 and year=2026 and month=8`, [u]);
ok('and STILL is not spending', Number(stillZero.rows[0].spent) === 0);

console.log('\n\x1b[1mAccount-only rules (0014)\x1b[0m');
const expenseCat = (await db.query(
  `select id from public.categories where user_id=$1 and kind='expense' limit 1`, [u])).rows[0].id;

const acctOnly = await db.query(
  `insert into public.merchant_rules (user_id, match_text, category_id, account_id, direction, transaction_type)
   values ($1, null, $2, $3, 'inflow', 'expense') returning id`,
  [u, expenseCat, checking.id]);
ok('a rule with no match text is allowed when it names an account', acctOnly.rows.length === 1);

try {
  await db.query(
    `insert into public.merchant_rules (user_id, match_text, category_id, account_id, transaction_type)
     values ($1, null, $2, null, 'expense')`, [u, expenseCat]);
  ok('a rule with neither text nor account is rejected', false);
} catch { ok('a rule with neither text nor account is rejected', true); }

try {
  await db.query(
    `insert into public.merchant_rules (user_id, match_text, category_id, account_id, direction, transaction_type)
     values ($1, null, $2, $3, 'inflow', 'expense')`, [u, expenseCat, checking.id]);
  ok('the same account-only rule cannot be added twice', false);
} catch { ok('the same account-only rule cannot be added twice', true); }

const other = await db.query(
  `insert into public.merchant_rules (user_id, match_text, category_id, account_id, direction, transaction_type)
   values ($1, null, $2, $3, 'outflow', 'expense') returning id`,
  [u, expenseCat, checking.id]);
ok('but the opposite direction on the same account is a separate rule',
   other.rows.length === 1);

// The client saves rules with an upsert. A unique index built on expressions
// cannot serve as an ON CONFLICT target, which is exactly the bug 0015 fixes —
// so exercise the real statement, not just the constraint.
console.log('\n\x1b[1mSaving a rule uses ON CONFLICT (0015)\x1b[0m');
const upsert = (text, account, dir, cat) => db.query(
  `insert into public.merchant_rules
     (user_id, match_text, category_id, account_id, direction, transaction_type, is_explicit)
   values ($1,$2,$3,$4,$5,'expense',true)
   on conflict (user_id, match_text, account_id, direction)
   do update set category_id = excluded.category_id
   returning id`,
  [u, text, cat, account, dir]);

try {
  const first = await upsert('trader joes', null, null, expenseCat);
  ok('an upsert with a column-list conflict target succeeds', first.rows.length === 1);

  const again = await upsert('trader joes', null, null, expenseCat);
  ok('re-saving the same rule updates it rather than duplicating',
     again.rows[0].id === first.rows[0].id);

  const scoped = await upsert('trader joes', checking.id, null, expenseCat);
  ok('the same words scoped to an account is a different rule',
     scoped.rows[0].id !== first.rows[0].id);

  const acct = await upsert(null, card.id, 'inflow', expenseCat);
  const acctAgain = await upsert(null, card.id, 'inflow', expenseCat);
  ok('an account-only rule upserts on itself too',
     acct.rows[0].id === acctAgain.rows[0].id);

  const count = await db.query(
    `select count(*)::int n from public.merchant_rules where user_id=$1
      and (match_text = 'trader joes' or (match_text is null and account_id = $2))`,
    [u, card.id]);
  ok('exactly three rules exist, not five', count.rows[0].n === 3, count.rows[0]);
} catch (err) {
  ok(`upsert works — ${err.message}`, false);
}

console.log(`\n\x1b[1m${pass} passed, ${fail} failed\x1b[0m\n`);
process.exit(fail ? 1 : 0);
