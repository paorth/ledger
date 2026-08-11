/**
 * Proves supabase/schema.sql actually creates a working database from nothing —
 * the exact thing a new installer pastes. A generated file nobody runs is a
 * generated file that quietly rots.
 */
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
let pass = 0, fail = 0;
const ok = (label, cond) => {
  if (cond) { console.log(`  \x1b[32m✓\x1b[0m ${label}`); pass++; }
  else { console.log(`  \x1b[31m✗ ${label}\x1b[0m`); fail++; }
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

console.log('\n\x1b[1mschema.sql builds a database from scratch\x1b[0m');
await db.exec(readFileSync(join(root, 'supabase', 'schema.sql'), 'utf8'));
ok('applies without error', true);

const tables = await db.query(`select table_name from information_schema.tables
                               where table_schema = 'public' and table_type = 'BASE TABLE'`);
const names = tables.rows.map((r) => r.table_name);
for (const t of ['accounts', 'transactions', 'categories', 'budget_periods',
                 'budget_allocations', 'savings_goals', 'merchant_rules',
                 'sync_credentials', 'profiles']) {
  ok(`${t} exists`, names.includes(t));
}

const unguarded = await db.query(`
  select c.relname from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity`);
ok('row-level security is on for every table',
   unguarded.rows.length === 0 || console.log('    unguarded:', unguarded.rows));

const views = await db.query(`
  select c.relname from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind = 'v'
    and not coalesce(c.reloptions::text like '%security_invoker=on%', false)`);
ok('every view sets security_invoker=on',
   views.rows.length === 0 || console.log('    leaky views:', views.rows));

console.log('\n\x1b[1mA new signup gets a usable starting point\x1b[0m');
const u = '22222222-2222-2222-2222-222222222222';
await db.query(`insert into auth.users (id, email) values ('${u}', 'new@example.com')`);
const seeded = await db.query(`select
  (select count(*) from public.accounts   where user_id='${u}') a,
  (select count(*) from public.categories where user_id='${u}') c,
  (select count(*) from public.profiles   where id='${u}') p`);
const { a, c, p } = seeded.rows[0];
ok(`seeded ${a} accounts`, Number(a) > 0);
ok(`seeded ${c} categories`, Number(c) > 0);
ok('created a profile', Number(p) === 1);

console.log(`\n\x1b[1m${pass} passed, ${fail} failed\x1b[0m\n`);
process.exit(fail ? 1 : 0);
