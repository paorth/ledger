// Applies 0001 + 0002 in Postgres (WASM) and tests the bank-sync invariants:
// dedupe, source consistency, credential secrecy, and that importing cannot
// corrupt the budget math from 0001.
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

const db = new PGlite();
let pass = 0, fail = 0;
const ok  = (m) => { pass++; console.log(`  \x1b[32m✓\x1b[0m ${m}`); };
const bad = (m, e) => { fail++; console.log(`  \x1b[31m✗\x1b[0m ${m}${e ? `\n      ${e}` : ''}`); };

async function rejects(label, sql) {
  try { await db.exec(sql); bad(`${label} — was ACCEPTED but should be rejected`); }
  catch { ok(`${label} — correctly rejected`); }
}
async function accepts(label, sql) {
  try { await db.exec(sql); ok(label); }
  catch (e) { bad(label, e.message); }
}

await db.exec(`
  -- Roles Supabase provides out of the box; PGlite has none of them.
  create role anon nologin;
  create role authenticated nologin;
  create role service_role nologin;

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

console.log('\n\x1b[1mApplying migrations\x1b[0m');
for (const file of ['0001_init.sql', '0002_bank_sync.sql', '0003_sync_admin_rpc.sql']) {
  try { await db.exec(readFileSync(`${DIR}/${file}`, 'utf8')); ok(`${file} applied`); }
  catch (e) { bad(`${file} failed`, e.message); process.exit(1); }
}

const U = '11111111-1111-1111-1111-111111111111';
const Q = `'${U}'`;
await db.exec(`insert into auth.users (id, email) values ('${U}', 'parker@example.com')`);

console.log('\n\x1b[1mSeeding\x1b[0m');
const cats = await db.query(`select count(*)::int n from public.categories where user_id=${Q}`);
Number(cats.rows[0].n) === 12
  ? ok('new signups get 12 categories including Uncategorized')
  : bad(`expected 12 categories, got ${cats.rows[0].n}`);
const unc = await db.query(`select count(*)::int n from public.categories where user_id=${Q} and name='Uncategorized'`);
Number(unc.rows[0].n) === 1 ? ok('Uncategorized exists') : bad('Uncategorized missing');

// Build a connection + mapped sync account.
await db.exec(`
  insert into public.sync_connections (id, user_id, provider)
  values ('aaaaaaaa-0000-0000-0000-000000000001', ${Q}, 'simplefin');
  insert into public.sync_accounts (id, user_id, connection_id, external_id, external_name, account_id)
  select 'bbbbbbbb-0000-0000-0000-000000000001', ${Q}, 'aaaaaaaa-0000-0000-0000-000000000001',
         'SFIN-ACCT-99', 'BMO Checking', a.id
  from public.accounts a where a.user_id = ${Q} and a.name = 'Checking';
`);
const SA = `'bbbbbbbb-0000-0000-0000-000000000001'`;
const FOOD = (await db.query(`select id from public.categories where user_id=${Q} and name='Food'`)).rows[0].id;
const ACCT = (await db.query(`select id from public.accounts where user_id=${Q} and name='Checking'`)).rows[0].id;

console.log('\n\x1b[1mDedupe — the guarantee that re-syncing is safe\x1b[0m');
const imported = (extId) => `
  insert into public.transactions
    (user_id, account_id, category_id, type, amount_cents, occurred_on,
     description, source, sync_account_id, external_id)
  values (${Q}, '${ACCT}', '${FOOD}', 'expense', -24627, '2026-08-01',
          'COSTCO WHSE #1234', 'imported', ${SA}, '${extId}')`;

await accepts('first import of a provider transaction', imported('SFIN-TXN-001'));
await rejects('re-importing the same provider transaction', imported('SFIN-TXN-001'));
await accepts('a different provider transaction', imported('SFIN-TXN-002'));

console.log('\n\x1b[1mSource consistency\x1b[0m');
await rejects('imported row with no external_id', `
  insert into public.transactions
    (user_id, account_id, category_id, type, amount_cents, occurred_on, source, sync_account_id)
  values (${Q}, '${ACCT}', '${FOOD}', 'expense', -100, '2026-08-01', 'imported', ${SA})`);
await rejects('manual row pretending to have a provider id', `
  insert into public.transactions
    (user_id, account_id, category_id, type, amount_cents, occurred_on, source, external_id)
  values (${Q}, '${ACCT}', '${FOOD}', 'expense', -100, '2026-08-01', 'manual', 'SFIN-TXN-003')`);
await accepts('a plain manual row still works', `
  insert into public.transactions
    (user_id, account_id, category_id, type, amount_cents, occurred_on, description)
  values (${Q}, '${ACCT}', '${FOOD}', 'expense', -1999, '2026-08-02', 'cash lunch')`);

console.log('\n\x1b[1m0001 invariants still hold for imported rows\x1b[0m');
await rejects('imported expense with a positive amount', `
  insert into public.transactions
    (user_id, account_id, category_id, type, amount_cents, occurred_on, source, sync_account_id, external_id)
  values (${Q}, '${ACCT}', '${FOOD}', 'expense', 5000, '2026-08-01', 'imported', ${SA}, 'SFIN-TXN-BAD')`);
await rejects('imported expense with no category', `
  insert into public.transactions
    (user_id, account_id, type, amount_cents, occurred_on, source, sync_account_id, external_id)
  values (${Q}, '${ACCT}', 'expense', -5000, '2026-08-01', 'imported', ${SA}, 'SFIN-TXN-BAD2')`);

const bal = await db.query(`select balance_cents from public.account_balances where account_id='${ACCT}'`);
Number(bal.rows[0].balance_cents) === -51253
  ? ok('imported + manual rows both flow into the derived balance (-51253)')
  : bad(`balance expected -51253, got ${bal.rows[0].balance_cents}`);

console.log('\n\x1b[1mCredential secrecy\x1b[0m');
await db.exec(`select set_config('request.jwt.claim.sub', '${U}', false)`);
const cid = await db.query(`select public.save_sync_credentials('https://user:secret@bridge.simplefin.org/access') as id`);
cid.rows[0].id ? ok('save_sync_credentials stores a token and returns a connection id') : bad('function returned nothing');

const stored = await db.query(`select access_url from public.sync_credentials`);
stored.rows[0]?.access_url?.includes('secret')
  ? ok('token is stored (visible to the service role only)')
  : bad('token was not stored');

await db.exec(`
  create role app_user nologin;
  grant usage on schema public, auth to app_user;
  grant select, insert, update, delete on all tables in schema public to app_user;
  grant execute on all functions in schema auth to app_user;
  grant execute on function public.save_sync_credentials(text) to app_user;
`);
await db.exec(`set role app_user; select set_config('request.jwt.claim.sub', '${U}', false);`);

const leak = await db.query(`select count(*)::int n from public.sync_credentials`);
Number(leak.rows[0].n) === 0
  ? ok('a logged-in user CANNOT read their own access token (deny-all RLS)')
  : bad(`LEAK: client read ${leak.rows[0].n} credential row(s)`);

const conns = await db.query(`select count(*)::int n from public.sync_connections`);
Number(conns.rows[0].n) === 1
  ? ok('but the connection record itself is visible, for status display')
  : bad(`expected 1 visible connection, got ${conns.rows[0].n}`);

const canWrite = await db.query(`select public.save_sync_credentials('https://user:rotated@bridge.simplefin.org/access') as id`);
canWrite.rows[0].id
  ? ok('and the user can still rotate the token they cannot read')
  : bad('token rotation failed');

// The admin variant takes a user_id, so a client being able to call it would
// let anyone attach a token to anyone else's account.
await rejects(
  'a logged-in user CANNOT call save_sync_credentials_admin',
  `select public.save_sync_credentials_admin(
     '22222222-2222-2222-2222-222222222222'::uuid, 'https://evil@example.com/x')`,
);

await db.exec('reset role');
const adminOk = await db.query(`
  insert into auth.users (id, email) values ('22222222-2222-2222-2222-222222222222', 'b@example.com')
  returning id`);
adminOk.rows[0].id ? ok('second user created for admin-path test') : bad('could not create user');

const adminCall = await db.query(`
  select public.save_sync_credentials_admin(
    '22222222-2222-2222-2222-222222222222'::uuid,
    'https://user:svc@bridge.simplefin.org/access') as id`);
adminCall.rows[0].id
  ? ok('the service role CAN store a token on a user\'s behalf (the Edge Function path)')
  : bad('admin credential save failed');

await rejects(
  'admin function refuses an unknown user id',
  `select public.save_sync_credentials_admin('99999999-9999-9999-9999-999999999999'::uuid, 'https://x/y')`,
);

console.log(`\n\x1b[1m${pass} passed, ${fail} failed\x1b[0m\n`);
process.exit(fail ? 1 : 0);
