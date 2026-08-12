-- ============================================================================
-- schema.sql — the complete database, for a fresh install.
--
-- GENERATED FILE. Do not edit; edit the migrations and run:
--     npm run build:schema
--
-- Paste the whole thing into the Supabase SQL editor and press Run. It creates
-- every table, view, function, policy, and trigger the app needs.
--
-- Upgrading an existing instance instead? Do NOT run this. Apply the files in
-- supabase/migrations/ in order, from wherever you left off.
--
-- Built from 14 migrations: 0001_init.sql … 0015_rule_conflict_target.sql
-- ============================================================================



-- ==========================================================================
-- 0001_init.sql
-- ==========================================================================

-- ============================================================================
-- Family Finance Tracker — initial schema
--
-- Conventions (see docs/SPEC.md §4):
--   * All money is INTEGER CENTS. Never float, never numeric-with-decimals.
--   * amount_cents is POSITIVE when money moves INTO an account, NEGATIVE out.
--     Uniform for assets and liabilities. Net worth = plain sum of balances.
--   * Balances and budget totals are NEVER stored. They are always derived
--     from the transaction ledger, so the two can never disagree.
--   * Every table is protected by row-level security: user_id = auth.uid().
-- ============================================================================

-- ─────────────────────────────────────────────────────────────────────────
-- profiles
-- ─────────────────────────────────────────────────────────────────────────
create table public.profiles (
  id                  uuid primary key references auth.users(id) on delete cascade,
  display_name        text,
  currency            text        not null default 'USD',
  -- Annual income target — the Budgeting sheet's "Goal" cell.
  income_goal_cents   bigint      not null default 0,
  timezone            text        not null default 'America/Denver',
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

-- ─────────────────────────────────────────────────────────────────────────
-- accounts
-- ─────────────────────────────────────────────────────────────────────────
create table public.accounts (
  id                     uuid primary key default gen_random_uuid(),
  user_id                uuid not null references auth.users(id) on delete cascade,
  name                   text not null,
  kind                   text not null check (kind in
                           ('checking','savings','cash','credit_card','investment','loan')),
  -- Opening balance = whatever the account held before tracking began.
  opening_balance_cents  bigint      not null default 0,
  -- Liabilities only; powers the "credit line" display on the dashboard.
  credit_limit_cents     bigint,
  color                  text        not null default '#6b7280',
  archived               boolean     not null default false,
  sort_order             integer     not null default 0,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),

  constraint accounts_name_not_blank check (length(trim(name)) > 0),
  constraint accounts_credit_limit_only_on_liabilities check (
    credit_limit_cents is null or kind in ('credit_card','loan')
  )
);

create index accounts_user_idx on public.accounts (user_id) where not archived;

-- Asset vs liability is derived from kind, never stored separately.
create or replace function public.account_class(kind text)
returns text language sql immutable as $$
  select case when kind in ('credit_card','loan') then 'liability' else 'asset' end;
$$;

-- ─────────────────────────────────────────────────────────────────────────
-- categories
--
-- NOTE: income is a transaction TYPE, not a category (SPEC §2 decision 6).
-- Income categories exist only to sub-label income (Paycheck vs Tips), never
-- to hold negative expense amounts the way the old sheet's "Deposited" did.
-- ─────────────────────────────────────────────────────────────────────────
create table public.categories (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users(id) on delete cascade,
  name        text not null,
  kind        text not null default 'expense' check (kind in ('expense','income')),
  color       text not null default '#6b7280',
  icon        text,
  archived    boolean     not null default false,
  sort_order  integer     not null default 0,
  created_at  timestamptz not null default now(),

  constraint categories_name_not_blank check (length(trim(name)) > 0),
  unique (user_id, name)
);

create index categories_user_idx on public.categories (user_id) where not archived;

-- ─────────────────────────────────────────────────────────────────────────
-- income_sources  (the sheet's PH / SWS / LM columns)
-- ─────────────────────────────────────────────────────────────────────────
create table public.income_sources (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users(id) on delete cascade,
  name        text not null,
  active      boolean     not null default true,
  created_at  timestamptz not null default now(),
  unique (user_id, name)
);

-- ─────────────────────────────────────────────────────────────────────────
-- reconciliations
--
-- "BMO actually says $X today." The app computes the delta against the ledger
-- and writes ONE adjustment transaction. Replaces the sheet's hand-entered
-- "Balancing" rows.
-- ─────────────────────────────────────────────────────────────────────────
create table public.reconciliations (
  id                       uuid primary key default gen_random_uuid(),
  user_id                  uuid not null references auth.users(id) on delete cascade,
  account_id               uuid not null references public.accounts(id) on delete cascade,
  occurred_on              date not null,
  statement_balance_cents  bigint not null,   -- what the bank says
  computed_balance_cents   bigint not null,   -- what the ledger said at the time
  note                     text,
  created_at               timestamptz not null default now()
);

create index reconciliations_account_idx on public.reconciliations (account_id, occurred_on desc);

-- ─────────────────────────────────────────────────────────────────────────
-- recurring_rules
-- ─────────────────────────────────────────────────────────────────────────
create table public.recurring_rules (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references auth.users(id) on delete cascade,
  account_id    uuid not null references public.accounts(id) on delete cascade,
  category_id   uuid references public.categories(id) on delete set null,
  type          text not null check (type in ('expense','income')),
  amount_cents  bigint not null,
  description   text,
  cadence       text not null check (cadence in ('weekly','biweekly','monthly','yearly')),
  next_due_on   date not null,
  active        boolean     not null default true,
  created_at    timestamptz not null default now()
);

create index recurring_rules_due_idx on public.recurring_rules (user_id, next_due_on) where active;

-- ─────────────────────────────────────────────────────────────────────────
-- transactions  — the ledger. Everything else is derived from this table.
-- ─────────────────────────────────────────────────────────────────────────
create table public.transactions (
  id                 uuid primary key default gen_random_uuid(),
  user_id            uuid not null references auth.users(id) on delete cascade,
  account_id         uuid not null references public.accounts(id) on delete cascade,
  category_id        uuid references public.categories(id) on delete set null,
  type               text not null check (type in ('expense','income','transfer','adjustment')),
  amount_cents       bigint not null,
  occurred_on        date   not null,
  description        text,
  notes              text,

  -- The two halves of a transfer share this id.
  transfer_group_id  uuid,
  reconciliation_id  uuid references public.reconciliations(id) on delete set null,
  recurring_rule_id  uuid references public.recurring_rules(id) on delete set null,

  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),

  -- A zero-amount transaction is always a mistake.
  constraint transactions_amount_nonzero check (amount_cents <> 0),

  -- Expenses and income must be categorized; transfers and adjustments must
  -- NOT be, because they are not spending and must never hit a budget.
  constraint transactions_category_matches_type check (
    (type in ('expense','income') and category_id is not null)
    or (type in ('transfer','adjustment') and category_id is null)
  ),

  -- Enforce the sign convention at the database level so no client bug can
  -- write an expense that increases a balance.
  constraint transactions_expense_is_negative check (
    type <> 'expense' or amount_cents < 0
  ),
  constraint transactions_income_is_positive check (
    type <> 'income' or amount_cents > 0
  ),

  constraint transactions_transfer_has_group check (
    type <> 'transfer' or transfer_group_id is not null
  )
);

create index transactions_user_date_idx    on public.transactions (user_id, occurred_on desc);
create index transactions_account_idx      on public.transactions (account_id, occurred_on desc);
create index transactions_category_idx     on public.transactions (category_id, occurred_on desc);
create index transactions_transfer_idx     on public.transactions (transfer_group_id)
  where transfer_group_id is not null;

-- ─────────────────────────────────────────────────────────────────────────
-- budget_periods / budget_allocations  (the AllocationRecords sheet)
-- ─────────────────────────────────────────────────────────────────────────
create table public.budget_periods (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users(id) on delete cascade,
  year        integer not null check (year between 1900 and 2200),
  month       integer not null check (month between 1 and 12),
  -- The sheet's NOTES column: "Bought the mini cooper this month..."
  notes       text,
  created_at  timestamptz not null default now(),
  unique (user_id, year, month)
);

create table public.budget_allocations (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references auth.users(id) on delete cascade,
  period_id     uuid not null references public.budget_periods(id) on delete cascade,
  category_id   uuid not null references public.categories(id) on delete cascade,
  amount_cents  bigint not null default 0 check (amount_cents >= 0),
  created_at    timestamptz not null default now(),
  unique (period_id, category_id)
);

create index budget_allocations_period_idx on public.budget_allocations (period_id);

-- ─────────────────────────────────────────────────────────────────────────
-- merchant_rules — quick-add's memory. "Costco" → Food.
-- ─────────────────────────────────────────────────────────────────────────
create table public.merchant_rules (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references auth.users(id) on delete cascade,
  match_text   text not null,
  category_id  uuid not null references public.categories(id) on delete cascade,
  account_id   uuid references public.accounts(id) on delete set null,
  hit_count    integer     not null default 1,
  updated_at   timestamptz not null default now(),
  unique (user_id, match_text)
);

-- ============================================================================
-- Derived views
--
-- security_invoker = on is REQUIRED: without it these views would run as their
-- owner and bypass row-level security, exposing every user's data to everyone.
-- ============================================================================

create view public.account_balances
with (security_invoker = on) as
select
  a.id                as account_id,
  a.user_id,
  a.name,
  a.kind,
  public.account_class(a.kind)                            as class,
  a.color,
  a.archived,
  a.credit_limit_cents,
  a.opening_balance_cents
    + coalesce(sum(t.amount_cents), 0)                     as balance_cents
from public.accounts a
left join public.transactions t on t.account_id = a.id
group by a.id;

-- Spent / allocated / remaining per category per month, computed from the
-- ledger. Transfers and adjustments are excluded by the type filter, so
-- moving money between your own accounts never looks like spending.
create view public.budget_status
with (security_invoker = on) as
select
  p.id                                    as period_id,
  p.user_id,
  p.year,
  p.month,
  c.id                                    as category_id,
  c.name                                  as category_name,
  c.color,
  coalesce(ba.amount_cents, 0)            as allocated_cents,
  coalesce(-sum(t.amount_cents) filter (
    where t.type = 'expense'
  ), 0)                                   as spent_cents,
  coalesce(ba.amount_cents, 0) + coalesce(sum(t.amount_cents) filter (
    where t.type = 'expense'
  ), 0)                                   as remaining_cents,
  count(t.id) filter (where t.type = 'expense') as transaction_count
from public.budget_periods p
join public.categories c
  on c.user_id = p.user_id and c.kind = 'expense' and not c.archived
left join public.budget_allocations ba
  on ba.period_id = p.id and ba.category_id = c.id
left join public.transactions t
  on t.category_id = c.id
 and t.user_id     = p.user_id
 and extract(year  from t.occurred_on) = p.year
 and extract(month from t.occurred_on) = p.month
group by p.id, c.id, ba.amount_cents;

-- ============================================================================
-- Row-level security
--
-- This is the real protection on the data. The frontend ships a public "anon"
-- key by design; these policies are what stop one user reading another's rows.
-- ============================================================================

alter table public.profiles           enable row level security;
alter table public.accounts           enable row level security;
alter table public.categories         enable row level security;
alter table public.income_sources     enable row level security;
alter table public.transactions       enable row level security;
alter table public.budget_periods     enable row level security;
alter table public.budget_allocations enable row level security;
alter table public.reconciliations    enable row level security;
alter table public.merchant_rules     enable row level security;
alter table public.recurring_rules    enable row level security;

-- profiles keys on id rather than user_id
create policy profiles_select on public.profiles for select using (auth.uid() = id);
create policy profiles_update on public.profiles for update using (auth.uid() = id) with check (auth.uid() = id);
create policy profiles_insert on public.profiles for insert with check (auth.uid() = id);

-- Every other table follows the identical user_id pattern.
do $$
declare t text;
begin
  foreach t in array array[
    'accounts','categories','income_sources','transactions',
    'budget_periods','budget_allocations','reconciliations',
    'merchant_rules','recurring_rules'
  ]
  loop
    execute format(
      'create policy %1$s_select on public.%1$I for select using (auth.uid() = user_id)', t);
    execute format(
      'create policy %1$s_insert on public.%1$I for insert with check (auth.uid() = user_id)', t);
    execute format(
      'create policy %1$s_update on public.%1$I for update using (auth.uid() = user_id) with check (auth.uid() = user_id)', t);
    execute format(
      'create policy %1$s_delete on public.%1$I for delete using (auth.uid() = user_id)', t);
  end loop;
end $$;

-- ============================================================================
-- New-user seeding
--
-- Family members should land in a working app, not an empty one. Accounts are
-- deliberately GENERIC (not Parker's BMO/VISA) — this is the family template.
-- Users rename them in Settings.
-- ============================================================================

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, display_name)
  values (new.id, coalesce(new.raw_user_meta_data->>'display_name', split_part(new.email, '@', 1)));

  insert into public.accounts (user_id, name, kind, color, sort_order) values
    (new.id, 'Checking',    'checking',    '#2563eb', 1),
    (new.id, 'Savings',     'savings',     '#7c3aed', 2),
    (new.id, 'Cash',        'cash',        '#d97706', 3),
    (new.id, 'Credit Card', 'credit_card', '#dc2626', 4);

  insert into public.categories (user_id, name, kind, color, sort_order) values
    (new.id, 'Rent',           'expense', '#ef4444', 1),
    (new.id, 'Food',           'expense', '#22c55e', 2),
    (new.id, 'Personal',       'expense', '#8b5cf6', 3),
    (new.id, 'Transportation', 'expense', '#0ea5e9', 4),
    (new.id, 'Utilities',      'expense', '#eab308', 5),
    (new.id, 'Investments',    'expense', '#14b8a6', 6),
    (new.id, 'Tuition',        'expense', '#f97316', 7),
    (new.id, 'Other',          'expense', '#6b7280', 8),
    (new.id, 'Paycheck',       'income',  '#16a34a', 1),
    (new.id, 'Tips',           'income',  '#65a30d', 2),
    (new.id, 'Other Income',   'income',  '#4d7c0f', 3);

  return new;
end $$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- ============================================================================
-- updated_at maintenance
-- ============================================================================

create or replace function public.touch_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end $$;

create trigger profiles_touch     before update on public.profiles
  for each row execute function public.touch_updated_at();
create trigger accounts_touch     before update on public.accounts
  for each row execute function public.touch_updated_at();
create trigger transactions_touch before update on public.transactions
  for each row execute function public.touch_updated_at();


-- ==========================================================================
-- 0002_bank_sync.sql
-- ==========================================================================

-- ============================================================================
-- Bank sync via SimpleFIN
--
-- Supersedes the manual-only decision (docs/SPEC.md §2 #1 → #8). Manual entry stays:
-- it's the fallback when a connection breaks, and the only way to log cash,
-- tips, and same-day purchases (SimpleFIN refreshes about once a day).
--
-- The invariants from 0001 are preserved exactly. In particular, imported
-- transactions still carry a category — they land in "Uncategorized" and are
-- flagged for review, rather than relaxing the category constraint. Weakening
-- an invariant to accommodate a new source is how ledgers start drifting.
-- ============================================================================

-- ─────────────────────────────────────────────────────────────────────────
-- sync_connections — one per linked provider account (one SimpleFIN account
-- can carry up to 25 institutions, so most users will have exactly one).
--
-- NOTE: no credentials live here. See sync_credentials below.
-- ─────────────────────────────────────────────────────────────────────────
create table public.sync_connections (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references auth.users(id) on delete cascade,
  provider        text not null default 'simplefin' check (provider in ('simplefin')),
  status          text not null default 'active'
                    check (status in ('active', 'error', 'disabled')),
  last_synced_at  timestamptz,
  last_error      text,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

create index sync_connections_user_idx on public.sync_connections (user_id);

-- ─────────────────────────────────────────────────────────────────────────
-- sync_credentials — the SimpleFIN access URL, which embeds a bearer secret
-- granting read access to the user's real bank data.
--
-- This table is deliberately UNREADABLE BY THE CLIENT. It has RLS enabled and
-- NO policies at all, so every anon/authenticated request returns nothing.
-- Only the sync Edge Function, using the service-role key, can read it.
--
-- Why not let a user read their own token? Because nothing in the UI needs it,
-- and a token that never reaches a browser can't leak from one. The write path
-- goes through a SECURITY DEFINER function so the client can save a token it
-- can never read back.
-- ─────────────────────────────────────────────────────────────────────────
create table public.sync_credentials (
  connection_id  uuid primary key references public.sync_connections(id) on delete cascade,
  user_id        uuid not null references auth.users(id) on delete cascade,
  access_url     text not null,
  created_at     timestamptz not null default now()
);

alter table public.sync_credentials enable row level security;
-- Intentionally no policies. Deny-all for every client role.

-- ─────────────────────────────────────────────────────────────────────────
-- sync_accounts — maps a provider-side account to one of the user's accounts.
-- Until account_id is set, the provider account is "unlinked": we've seen it,
-- but the user hasn't said which of their accounts it is, so nothing imports.
-- ─────────────────────────────────────────────────────────────────────────
create table public.sync_accounts (
  id                  uuid primary key default gen_random_uuid(),
  user_id             uuid not null references auth.users(id) on delete cascade,
  connection_id       uuid not null references public.sync_connections(id) on delete cascade,
  -- Provider's stable id for the account.
  external_id         text not null,
  external_name       text,
  external_org        text,
  -- Null until the user maps it. Import is skipped while null.
  account_id          uuid references public.accounts(id) on delete set null,
  -- Provider's reported balance, for drift detection against our ledger.
  reported_balance_cents  bigint,
  reported_at         timestamptz,
  ignored             boolean not null default false,
  created_at          timestamptz not null default now(),

  unique (connection_id, external_id)
);

create index sync_accounts_user_idx on public.sync_accounts (user_id);

-- ─────────────────────────────────────────────────────────────────────────
-- sync_runs — an audit trail. When a family member says "my transactions
-- stopped showing up," this answers it without guessing.
-- ─────────────────────────────────────────────────────────────────────────
create table public.sync_runs (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references auth.users(id) on delete cascade,
  connection_id   uuid not null references public.sync_connections(id) on delete cascade,
  started_at      timestamptz not null default now(),
  finished_at     timestamptz,
  status          text not null default 'running'
                    check (status in ('running', 'success', 'error')),
  imported_count  integer not null default 0,
  skipped_count   integer not null default 0,
  error_message   text
);

create index sync_runs_recent_idx on public.sync_runs (user_id, started_at desc);

-- ─────────────────────────────────────────────────────────────────────────
-- transactions: dedupe + review columns
-- ─────────────────────────────────────────────────────────────────────────
alter table public.transactions
  add column sync_account_id uuid references public.sync_accounts(id) on delete set null,
  -- Provider's transaction id. The dedupe key: re-running a sync must never
  -- double-import, and SimpleFIN re-sends recent transactions every pull.
  add column external_id text,
  -- Provider still calls it pending; amount/date may change before it posts.
  add column is_pending boolean not null default false,
  -- Imported and not yet confirmed by a human.
  add column needs_review boolean not null default false,
  add column source text not null default 'manual'
    check (source in ('manual', 'imported'));

-- The dedupe guarantee, enforced by the database rather than by careful code.
create unique index transactions_external_unique
  on public.transactions (sync_account_id, external_id)
  where external_id is not null;

create index transactions_needs_review_idx
  on public.transactions (user_id, occurred_on desc) where needs_review;

-- Imported rows must be traceable to their source account, and manual rows
-- must not pretend to have one.
alter table public.transactions
  add constraint transactions_source_consistent check (
    (source = 'imported' and sync_account_id is not null and external_id is not null)
    or (source = 'manual' and external_id is null)
  );

-- ─────────────────────────────────────────────────────────────────────────
-- Row-level security for the new tables (sync_credentials excluded on purpose)
-- ─────────────────────────────────────────────────────────────────────────
alter table public.sync_connections enable row level security;
alter table public.sync_accounts    enable row level security;
alter table public.sync_runs        enable row level security;

do $$
declare t text;
begin
  foreach t in array array['sync_connections', 'sync_accounts', 'sync_runs']
  loop
    execute format(
      'create policy %1$s_select on public.%1$I for select using (auth.uid() = user_id)', t);
    execute format(
      'create policy %1$s_insert on public.%1$I for insert with check (auth.uid() = user_id)', t);
    execute format(
      'create policy %1$s_update on public.%1$I for update using (auth.uid() = user_id) with check (auth.uid() = user_id)', t);
    execute format(
      'create policy %1$s_delete on public.%1$I for delete using (auth.uid() = user_id)', t);
  end loop;
end $$;

-- ─────────────────────────────────────────────────────────────────────────
-- Uncategorized: the landing category for imported transactions.
--
-- This preserves 0001's rule that every expense and income row has a category,
-- so budget math and the sign constraints keep working untouched.
-- ─────────────────────────────────────────────────────────────────────────
insert into public.categories (user_id, name, kind, color, sort_order)
select id, 'Uncategorized', 'expense', '#64748b', 99 from auth.users
on conflict (user_id, name) do nothing;

-- Seed it for future signups too.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, display_name)
  values (new.id, coalesce(new.raw_user_meta_data->>'display_name', split_part(new.email, '@', 1)));

  insert into public.accounts (user_id, name, kind, color, sort_order) values
    (new.id, 'Checking',    'checking',    '#2563eb', 1),
    (new.id, 'Savings',     'savings',     '#7c3aed', 2),
    (new.id, 'Cash',        'cash',        '#d97706', 3),
    (new.id, 'Credit Card', 'credit_card', '#dc2626', 4);

  insert into public.categories (user_id, name, kind, color, sort_order) values
    (new.id, 'Rent',           'expense', '#ef4444', 1),
    (new.id, 'Food',           'expense', '#22c55e', 2),
    (new.id, 'Personal',       'expense', '#8b5cf6', 3),
    (new.id, 'Transportation', 'expense', '#0ea5e9', 4),
    (new.id, 'Utilities',      'expense', '#eab308', 5),
    (new.id, 'Investments',    'expense', '#14b8a6', 6),
    (new.id, 'Tuition',        'expense', '#f97316', 7),
    (new.id, 'Other',          'expense', '#6b7280', 8),
    (new.id, 'Uncategorized',  'expense', '#64748b', 99),
    (new.id, 'Paycheck',       'income',  '#16a34a', 1),
    (new.id, 'Tips',           'income',  '#65a30d', 2),
    (new.id, 'Other Income',   'income',  '#4d7c0f', 3);

  return new;
end $$;

-- ─────────────────────────────────────────────────────────────────────────
-- save_sync_credentials — write-only path for the access token.
--
-- SECURITY DEFINER so the client can store a token it has no policy to read.
-- Creates the connection row on first use and returns its id.
-- ─────────────────────────────────────────────────────────────────────────
create or replace function public.save_sync_credentials(p_access_url text)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_connection_id uuid;
begin
  if v_user_id is null then
    raise exception 'not authenticated';
  end if;
  if p_access_url is null or length(trim(p_access_url)) = 0 then
    raise exception 'access url required';
  end if;

  select id into v_connection_id
  from public.sync_connections
  where user_id = v_user_id and provider = 'simplefin'
  limit 1;

  if v_connection_id is null then
    insert into public.sync_connections (user_id, provider)
    values (v_user_id, 'simplefin')
    returning id into v_connection_id;
  else
    update public.sync_connections
       set status = 'active', last_error = null, updated_at = now()
     where id = v_connection_id;
  end if;

  insert into public.sync_credentials (connection_id, user_id, access_url)
  values (v_connection_id, v_user_id, trim(p_access_url))
  on conflict (connection_id) do update set access_url = excluded.access_url;

  return v_connection_id;
end $$;

revoke all on function public.save_sync_credentials(text) from public;
grant execute on function public.save_sync_credentials(text) to authenticated;

create trigger sync_connections_touch before update on public.sync_connections
  for each row execute function public.touch_updated_at();


-- ==========================================================================
-- 0003_sync_admin_rpc.sql
-- ==========================================================================

-- ============================================================================
-- save_sync_credentials_admin — the service-role counterpart to
-- save_sync_credentials.
--
-- The Edge Function performs the SimpleFIN token claim, so it must store the
-- resulting access URL. It runs as the service role, where auth.uid() is null,
-- so the user-facing function can't be reused — it needs the user id passed in.
--
-- Access is revoked from every client role. Only the service role (which
-- bypasses RLS by design) can call it, so passing an arbitrary user_id is not
-- an escalation path for anyone who could not already read the whole database.
-- ============================================================================

create or replace function public.save_sync_credentials_admin(
  p_user_id uuid,
  p_access_url text
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_connection_id uuid;
begin
  if p_user_id is null then
    raise exception 'user id required';
  end if;
  if p_access_url is null or length(trim(p_access_url)) = 0 then
    raise exception 'access url required';
  end if;
  if not exists (select 1 from auth.users where id = p_user_id) then
    raise exception 'unknown user';
  end if;

  select id into v_connection_id
  from public.sync_connections
  where user_id = p_user_id and provider = 'simplefin'
  limit 1;

  if v_connection_id is null then
    insert into public.sync_connections (user_id, provider)
    values (p_user_id, 'simplefin')
    returning id into v_connection_id;
  else
    update public.sync_connections
       set status = 'active', last_error = null, updated_at = now()
     where id = v_connection_id;
  end if;

  insert into public.sync_credentials (connection_id, user_id, access_url)
  values (v_connection_id, p_user_id, trim(p_access_url))
  on conflict (connection_id) do update set access_url = excluded.access_url;

  return v_connection_id;
end $$;

-- Clients must never call this: it takes a user id as an argument.
revoke all on function public.save_sync_credentials_admin(uuid, text) from public;
revoke all on function public.save_sync_credentials_admin(uuid, text) from anon;
revoke all on function public.save_sync_credentials_admin(uuid, text) from authenticated;


-- ==========================================================================
-- 0004_goals_and_income.sql
-- ==========================================================================

-- ============================================================================
-- Savings goals, monthly budget confirmation, and income by source.
--
-- Three things from Parker's spreadsheet workflow that the app didn't model:
--
--  1. The "Save Budget" ritual. A month starts as a DRAFT pre-filled from last
--     month, gets adjusted (a trip, a purchase), then CONFIRMED. Confirming is
--     what his button did by hand; here the archive is just the row itself.
--  2. Saving toward a specific purchase, as a line inside the budget rather
--     than a separate system — "I want a bike, put $150/mo toward it."
--  3. Income split by job (his PH / SWS / LM columns).
--
-- Decisions carried forward: no rollover of unspent allocations (his sheet
-- resets monthly), and unallocated categories are allowed.
-- ============================================================================

-- ─────────────────────────────────────────────────────────────────────────
-- budget_periods: draft → confirmed
-- ─────────────────────────────────────────────────────────────────────────
alter table public.budget_periods
  add column status text not null default 'draft'
    check (status in ('draft', 'confirmed')),
  add column confirmed_at timestamptz;

-- Keep the flag and the timestamp from disagreeing.
alter table public.budget_periods
  add constraint budget_periods_confirmed_has_timestamp check (
    (status = 'confirmed' and confirmed_at is not null)
    or (status = 'draft' and confirmed_at is null)
  );

-- ─────────────────────────────────────────────────────────────────────────
-- savings_goals — "I want to buy X"
-- ─────────────────────────────────────────────────────────────────────────
create table public.savings_goals (
  id                          uuid primary key default gen_random_uuid(),
  user_id                     uuid not null references auth.users(id) on delete cascade,
  name                        text not null,
  target_cents                bigint not null check (target_cents > 0),
  -- Optional. With a date the app can compute required pace; without one it
  -- just tracks progress.
  target_date                 date,
  -- The slider value: what he intends to put aside each month.
  monthly_contribution_cents  bigint not null default 0 check (monthly_contribution_cents >= 0),
  -- Where the money actually sits (SoFi savings, in Parker's case).
  funding_account_id          uuid references public.accounts(id) on delete set null,
  status                      text not null default 'active'
                                check (status in ('active', 'paused', 'achieved', 'abandoned')),
  achieved_at                 timestamptz,
  color                       text not null default '#e0a34a',
  sort_order                  integer not null default 0,
  notes                       text,
  created_at                  timestamptz not null default now(),
  updated_at                  timestamptz not null default now(),

  constraint savings_goals_name_not_blank check (length(trim(name)) > 0)
);

create index savings_goals_user_idx on public.savings_goals (user_id)
  where status = 'active';

-- ─────────────────────────────────────────────────────────────────────────
-- goal_contributions — one row per goal per month.
--
-- planned_cents is set when the month's budget is confirmed and is what shows
-- as a budget line. actual_cents is what really went in, adjusted at month end
-- ("either less amount saved or more amount saved for it").
--
-- Progress against a goal is always sum(actual_cents) — never a stored total,
-- same rule as account balances.
-- ─────────────────────────────────────────────────────────────────────────
create table public.goal_contributions (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references auth.users(id) on delete cascade,
  goal_id         uuid not null references public.savings_goals(id) on delete cascade,
  period_id       uuid not null references public.budget_periods(id) on delete cascade,
  planned_cents   bigint not null default 0 check (planned_cents >= 0),
  actual_cents    bigint not null default 0 check (actual_cents >= 0),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),

  unique (goal_id, period_id)
);

create index goal_contributions_period_idx on public.goal_contributions (period_id);

-- ─────────────────────────────────────────────────────────────────────────
-- Income by source (his PH / SWS / LM columns)
-- ─────────────────────────────────────────────────────────────────────────
alter table public.income_sources
  add column color text not null default '#4ec99a',
  add column sort_order integer not null default 0;

alter table public.transactions
  add column income_source_id uuid references public.income_sources(id) on delete set null;

-- A job can only be attached to money coming in.
alter table public.transactions
  add constraint transactions_income_source_only_on_income check (
    income_source_id is null or type = 'income'
  );

create index transactions_income_source_idx
  on public.transactions (income_source_id, occurred_on desc)
  where income_source_id is not null;

-- Annual earnings target lives on the profile alongside income_goal_cents,
-- which until now had no UI. Period lets it mean a school year rather than a
-- calendar year if that's what he tracks.
alter table public.profiles
  add column income_goal_start date,
  add column income_goal_end date;

-- ─────────────────────────────────────────────────────────────────────────
-- Derived views
-- ─────────────────────────────────────────────────────────────────────────

-- Progress per goal, computed from contributions. Never stored.
create view public.goal_progress
with (security_invoker = on) as
select
  g.id                                        as goal_id,
  g.user_id,
  g.name,
  g.target_cents,
  g.target_date,
  g.monthly_contribution_cents,
  g.status,
  g.color,
  coalesce(sum(gc.actual_cents), 0)           as saved_cents,
  greatest(g.target_cents - coalesce(sum(gc.actual_cents), 0), 0) as remaining_cents,
  case when g.target_cents > 0
    then least(coalesce(sum(gc.actual_cents), 0)::numeric / g.target_cents, 1)
    else 0 end                                as progress_ratio,
  -- Whole months left, floor 0. Used to work out the pace needed.
  case when g.target_date is null then null
    else greatest(
      (date_part('year', age(g.target_date, current_date)) * 12
       + date_part('month', age(g.target_date, current_date)))::int, 0)
  end                                         as months_remaining
from public.savings_goals g
left join public.goal_contributions gc on gc.goal_id = g.id
group by g.id;

-- One row per month with the plan totals, so the budget screen and the
-- "move this much from savings" number come from the same place.
create view public.period_summary
with (security_invoker = on) as
select
  p.id                                        as period_id,
  p.user_id,
  p.year,
  p.month,
  p.status,
  p.notes,
  coalesce((select sum(ba.amount_cents) from public.budget_allocations ba
             where ba.period_id = p.id), 0)   as allocated_cents,
  coalesce((select sum(gc.planned_cents) from public.goal_contributions gc
             where gc.period_id = p.id), 0)   as goals_planned_cents,
  coalesce((select -sum(t.amount_cents) from public.transactions t
             where t.user_id = p.user_id and t.type = 'expense'
               and extract(year from t.occurred_on) = p.year
               and extract(month from t.occurred_on) = p.month), 0) as spent_cents,
  coalesce((select sum(t.amount_cents) from public.transactions t
             where t.user_id = p.user_id and t.type = 'income'
               and extract(year from t.occurred_on) = p.year
               and extract(month from t.occurred_on) = p.month), 0) as income_cents
from public.budget_periods p;

-- ─────────────────────────────────────────────────────────────────────────
-- RLS
-- ─────────────────────────────────────────────────────────────────────────
alter table public.savings_goals       enable row level security;
alter table public.goal_contributions  enable row level security;

do $$
declare t text;
begin
  foreach t in array array['savings_goals', 'goal_contributions']
  loop
    execute format(
      'create policy %1$s_select on public.%1$I for select using (auth.uid() = user_id)', t);
    execute format(
      'create policy %1$s_insert on public.%1$I for insert with check (auth.uid() = user_id)', t);
    execute format(
      'create policy %1$s_update on public.%1$I for update using (auth.uid() = user_id) with check (auth.uid() = user_id)', t);
    execute format(
      'create policy %1$s_delete on public.%1$I for delete using (auth.uid() = user_id)', t);
  end loop;
end $$;

create trigger savings_goals_touch before update on public.savings_goals
  for each row execute function public.touch_updated_at();
create trigger goal_contributions_touch before update on public.goal_contributions
  for each row execute function public.touch_updated_at();

-- ─────────────────────────────────────────────────────────────────────────
-- start_month — the "confirm this month's plan" entry point.
--
-- Creates the period if needed and pre-fills it from the most recent CONFIRMED
-- month: allocations copied forward, and a contribution row for every active
-- goal at its current slider value. Idempotent — calling it twice never
-- doubles anything, and it never overwrites a period already confirmed.
-- ─────────────────────────────────────────────────────────────────────────
create or replace function public.start_month(p_year int, p_month int)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_period_id uuid;
  v_prev_period_id uuid;
  v_status text;
begin
  if v_user_id is null then raise exception 'not authenticated'; end if;
  if p_month < 1 or p_month > 12 then raise exception 'month must be 1-12'; end if;

  select id, status into v_period_id, v_status
  from public.budget_periods
  where user_id = v_user_id and year = p_year and month = p_month;

  if v_period_id is null then
    insert into public.budget_periods (user_id, year, month)
    values (v_user_id, p_year, p_month)
    returning id into v_period_id;
    v_status := 'draft';
  end if;

  -- Confirmed months are the plan of record. Leave them alone.
  if v_status = 'confirmed' then
    return v_period_id;
  end if;

  -- Carry forward the last confirmed month's allocations, for categories that
  -- don't already have a value this month.
  select id into v_prev_period_id
  from public.budget_periods
  where user_id = v_user_id
    and status = 'confirmed'
    and (year * 12 + month) < (p_year * 12 + p_month)
  order by year desc, month desc
  limit 1;

  if v_prev_period_id is not null then
    insert into public.budget_allocations (user_id, period_id, category_id, amount_cents)
    select v_user_id, v_period_id, ba.category_id, ba.amount_cents
    from public.budget_allocations ba
    where ba.period_id = v_prev_period_id
      and ba.amount_cents > 0
    on conflict (period_id, category_id) do nothing;
  end if;

  -- Every active goal gets this month's contribution at its current setting.
  insert into public.goal_contributions (user_id, goal_id, period_id, planned_cents)
  select v_user_id, g.id, v_period_id, g.monthly_contribution_cents
  from public.savings_goals g
  where g.user_id = v_user_id and g.status = 'active'
  on conflict (goal_id, period_id) do nothing;

  return v_period_id;
end $$;

revoke all on function public.start_month(int, int) from public;
grant execute on function public.start_month(int, int) to authenticated;

-- ─────────────────────────────────────────────────────────────────────────
-- confirm_month — locks the plan. Sets flag and timestamp together so the
-- check constraint above can never be violated by a partial update.
-- ─────────────────────────────────────────────────────────────────────────
create or replace function public.confirm_month(p_period_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare v_user_id uuid := auth.uid();
begin
  if v_user_id is null then raise exception 'not authenticated'; end if;

  update public.budget_periods
     set status = 'confirmed', confirmed_at = now()
   where id = p_period_id and user_id = v_user_id;

  if not found then raise exception 'no such budget period'; end if;
end $$;

revoke all on function public.confirm_month(uuid) from public;
grant execute on function public.confirm_month(uuid) to authenticated;

-- ─────────────────────────────────────────────────────────────────────────
-- A goal created mid-month must join the month already in progress.
--
-- Without this, adding a goal on the 12th would silently do nothing until the
-- following month — the contribution would appear in no budget, and the user
-- would reasonably think the app had lost it. Confirmed months are left alone:
-- they are the plan of record and a new goal doesn't retroactively change what
-- was planned.
-- ─────────────────────────────────────────────────────────────────────────
create or replace function public.attach_goal_to_open_periods()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.status <> 'active' then return new; end if;

  insert into public.goal_contributions (user_id, goal_id, period_id, planned_cents)
  select new.user_id, new.id, p.id, new.monthly_contribution_cents
  from public.budget_periods p
  where p.user_id = new.user_id
    and p.status = 'draft'
    and (p.year * 12 + p.month)
        >= (extract(year from current_date)::int * 12 + extract(month from current_date)::int)
  on conflict (goal_id, period_id) do nothing;

  return new;
end $$;

create trigger savings_goals_attach
  after insert on public.savings_goals
  for each row execute function public.attach_goal_to_open_periods();


-- ==========================================================================
-- 0005_percent_budgeting.sql
-- ==========================================================================

-- ============================================================================
-- Percent-of-income budgeting, income forecasting, and transfer rules.
--
-- Parker's model, in his words: hard budgets like rent come off the top, then
-- "say I have $100 left after the hard budgets, I want to spend 5% of that on
-- gas, 10% on personal" — and a second tier for "if there's extra money, 5% of
-- that towards this."
--
-- So allocation resolves in four stages, in this order:
--
--   1. FIXED          rent, utilities — exact dollars, taken off the top
--                     (committed savings-goal contributions count here too)
--   2. POOL           effective income − everything fixed
--   3. PERCENT_OF_POOL   gas 5%, personal 10% — splits the pool
--   4. PERCENT_OF_SURPLUS  whatever the percentages didn't claim
--
-- Nothing is stored resolved. The `budget_plan` view computes all four stages
-- from the inputs every time it's read, same rule as balances and goal
-- progress: a stored derived number is one that can disagree with its inputs.
-- ============================================================================

-- ─────────────────────────────────────────────────────────────────────────
-- Allocation modes
-- ─────────────────────────────────────────────────────────────────────────
alter table public.budget_allocations
  add column mode text not null default 'fixed'
    check (mode in ('fixed', 'percent_of_pool', 'percent_of_surplus')),
  -- Basis points: 550 = 5.5%. Integer, for the same reason money is integer
  -- cents — a percentage stored as a float reintroduces the drift we removed.
  add column percent_bps integer check (percent_bps between 0 and 10000);

-- A row is one mode or the other, never a confusing half-state.
alter table public.budget_allocations
  add constraint budget_allocations_mode_fields check (
    (mode = 'fixed' and percent_bps is null)
    or (mode <> 'fixed' and percent_bps is not null)
  );

-- ─────────────────────────────────────────────────────────────────────────
-- Income forecasting
--
-- Parker: "income is week by week for both jobs - however it varies so I would
-- like to be able to change the predictions." A per-job weekly estimate, with
-- a per-month override when a month is unusual.
-- ─────────────────────────────────────────────────────────────────────────
alter table public.income_sources
  add column weekly_estimate_cents bigint not null default 0
    check (weekly_estimate_cents >= 0);

create table public.income_forecasts (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid not null references auth.users(id) on delete cascade,
  period_id        uuid not null references public.budget_periods(id) on delete cascade,
  income_source_id uuid not null references public.income_sources(id) on delete cascade,
  -- This month's prediction for this job. Seeded from the weekly estimate.
  predicted_cents  bigint not null default 0 check (predicted_cents >= 0),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),

  unique (period_id, income_source_id)
);

create index income_forecasts_period_idx on public.income_forecasts (period_id);

-- How to reconcile prediction with reality, per month.
--
--   predicted — plan from the forecast only; actual earnings don't move the budget
--   actual    — use only money actually received (budget starts at zero each month)
--   greatest  — DEFAULT. Forecast holds early in the month; once actual earnings
--               exceed it, the extra becomes budgetable.
--
-- `greatest` is the default because the alternatives each break one half of the
-- month: `actual` gives a $0 budget on the 1st, and `predicted` ignores a good
-- month entirely. It never budgets away money that hasn't arrived.
alter table public.budget_periods
  add column income_basis text not null default 'greatest'
    check (income_basis in ('predicted', 'actual', 'greatest'));

-- ─────────────────────────────────────────────────────────────────────────
-- Goals can also be funded from surplus
--
-- "if there's extra money, 5% of that towards this" applies to savings goals
-- as much as to spending categories.
-- ─────────────────────────────────────────────────────────────────────────
alter table public.savings_goals
  add column funding_mode text not null default 'fixed'
    check (funding_mode in ('fixed', 'percent_of_surplus')),
  add column surplus_percent_bps integer check (surplus_percent_bps between 0 and 10000);

alter table public.savings_goals
  add constraint savings_goals_funding_fields check (
    (funding_mode = 'fixed' and surplus_percent_bps is null)
    or (funding_mode = 'percent_of_surplus' and surplus_percent_bps is not null)
  );

-- ─────────────────────────────────────────────────────────────────────────
-- transfer_rules — "credit cards paid via BMO checking"
--
-- Solves the problem bank sync creates: a credit-card payment arrives on the
-- card as money-in and reads as income. The rule says where the other side
-- lives, so both halves get written as a transfer instead — no phantom income,
-- no spending double-count.
--
-- It also keeps an UNSYNCED account current. Parker's BMO can't connect
-- (MX dropped support), so when the Discover card shows a payment, the app
-- writes the matching BMO outflow itself.
-- ─────────────────────────────────────────────────────────────────────────
create table public.transfer_rules (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid not null references auth.users(id) on delete cascade,
  name             text not null,
  -- Which account's activity triggers the rule (e.g. the Discover card).
  trigger_account_id uuid not null references public.accounts(id) on delete cascade,
  -- Which direction of money on that account fires it. A payment TO a credit
  -- card arrives as money in, so 'inflow' is the credit-card-payment case.
  trigger_direction text not null default 'inflow'
    check (trigger_direction in ('inflow', 'outflow')),
  -- The other side of the transfer (e.g. BMO checking).
  counterpart_account_id uuid not null references public.accounts(id) on delete cascade,
  -- Only fire when the description matches (case-insensitive substring).
  -- Null means any transaction in that direction.
  match_text       text,
  -- Below this, don't fire — avoids reclassifying a $2 refund as a transfer.
  min_amount_cents bigint not null default 0 check (min_amount_cents >= 0),
  active           boolean not null default true,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),

  constraint transfer_rules_name_not_blank check (length(trim(name)) > 0),
  -- A transfer between an account and itself is not a transfer.
  constraint transfer_rules_distinct_accounts
    check (trigger_account_id <> counterpart_account_id)
);

create index transfer_rules_trigger_idx
  on public.transfer_rules (trigger_account_id) where active;

-- ─────────────────────────────────────────────────────────────────────────
-- budget_plan — the four-stage resolution, computed on read
-- ─────────────────────────────────────────────────────────────────────────
create view public.budget_plan
with (security_invoker = on) as
with income as (
  select
    p.id                                          as period_id,
    p.user_id,
    p.year,
    p.month,
    p.status,
    p.income_basis,
    coalesce((select sum(f.predicted_cents) from public.income_forecasts f
               where f.period_id = p.id), 0)      as predicted_income_cents,
    coalesce((select sum(t.amount_cents) from public.transactions t
               where t.user_id = p.user_id and t.type = 'income'
                 and extract(year  from t.occurred_on) = p.year
                 and extract(month from t.occurred_on) = p.month), 0) as actual_income_cents
  from public.budget_periods p
),
effective as (
  select i.*,
    case i.income_basis
      when 'predicted' then i.predicted_income_cents
      when 'actual'    then i.actual_income_cents
      else greatest(i.predicted_income_cents, i.actual_income_cents)
    end as effective_income_cents
  from income i
),
committed as (
  select e.*,
    coalesce((select sum(ba.amount_cents) from public.budget_allocations ba
               where ba.period_id = e.period_id and ba.mode = 'fixed'), 0)
      as fixed_cents,
    -- Committed savings come off the top with the other fixed lines.
    coalesce((select sum(gc.planned_cents)
                from public.goal_contributions gc
                join public.savings_goals g on g.id = gc.goal_id
               where gc.period_id = e.period_id and g.funding_mode = 'fixed'), 0)
      as goals_fixed_cents
  from effective e
),
pooled as (
  select c.*,
    greatest(c.effective_income_cents - c.fixed_cents - c.goals_fixed_cents, 0) as pool_cents
  from committed c
),
tier1 as (
  select p.*,
    coalesce((select sum(round(p.pool_cents * ba.percent_bps / 10000.0))
                from public.budget_allocations ba
               where ba.period_id = p.period_id and ba.mode = 'percent_of_pool'), 0)::bigint
      as tier1_cents
  from pooled p
)
select
  t.period_id,
  t.user_id,
  t.year,
  t.month,
  t.status,
  t.income_basis,
  t.predicted_income_cents,
  t.actual_income_cents,
  t.effective_income_cents,
  t.fixed_cents,
  t.goals_fixed_cents,
  t.pool_cents,
  t.tier1_cents,
  -- What the percentages didn't claim. The "if there's extra money" bucket.
  greatest(t.pool_cents - t.tier1_cents, 0) as surplus_cents
from tier1 t;

-- Per-category resolved allocation, using the stages above.
create view public.allocation_resolved
with (security_invoker = on) as
select
  ba.id                as allocation_id,
  ba.user_id,
  ba.period_id,
  ba.category_id,
  c.name               as category_name,
  c.color,
  ba.mode,
  ba.percent_bps,
  case ba.mode
    when 'fixed' then ba.amount_cents
    when 'percent_of_pool'
      then round(bp.pool_cents * ba.percent_bps / 10000.0)::bigint
    when 'percent_of_surplus'
      then round(bp.surplus_cents * ba.percent_bps / 10000.0)::bigint
  end                  as resolved_cents
from public.budget_allocations ba
join public.categories c  on c.id = ba.category_id
join public.budget_plan bp on bp.period_id = ba.period_id;

-- Per-goal resolved contribution, same idea.
create view public.goal_contribution_resolved
with (security_invoker = on) as
select
  gc.id            as contribution_id,
  gc.user_id,
  gc.period_id,
  gc.goal_id,
  g.name           as goal_name,
  g.funding_mode,
  gc.actual_cents,
  case g.funding_mode
    when 'fixed' then gc.planned_cents
    else round(bp.surplus_cents * g.surplus_percent_bps / 10000.0)::bigint
  end              as resolved_planned_cents
from public.goal_contributions gc
join public.savings_goals g on g.id = gc.goal_id
join public.budget_plan bp  on bp.period_id = gc.period_id;

-- ─────────────────────────────────────────────────────────────────────────
-- RLS
-- ─────────────────────────────────────────────────────────────────────────
alter table public.income_forecasts enable row level security;
alter table public.transfer_rules   enable row level security;

do $$
declare t text;
begin
  foreach t in array array['income_forecasts', 'transfer_rules']
  loop
    execute format(
      'create policy %1$s_select on public.%1$I for select using (auth.uid() = user_id)', t);
    execute format(
      'create policy %1$s_insert on public.%1$I for insert with check (auth.uid() = user_id)', t);
    execute format(
      'create policy %1$s_update on public.%1$I for update using (auth.uid() = user_id) with check (auth.uid() = user_id)', t);
    execute format(
      'create policy %1$s_delete on public.%1$I for delete using (auth.uid() = user_id)', t);
  end loop;
end $$;

create trigger income_forecasts_touch before update on public.income_forecasts
  for each row execute function public.touch_updated_at();
create trigger transfer_rules_touch before update on public.transfer_rules
  for each row execute function public.touch_updated_at();

-- ─────────────────────────────────────────────────────────────────────────
-- start_month also seeds income forecasts from each job's weekly estimate.
-- ─────────────────────────────────────────────────────────────────────────
create or replace function public.start_month(p_year int, p_month int)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_period_id uuid;
  v_prev_period_id uuid;
  v_status text;
  v_weeks numeric;
begin
  if v_user_id is null then raise exception 'not authenticated'; end if;
  if p_month < 1 or p_month > 12 then raise exception 'month must be 1-12'; end if;

  select id, status into v_period_id, v_status
  from public.budget_periods
  where user_id = v_user_id and year = p_year and month = p_month;

  if v_period_id is null then
    insert into public.budget_periods (user_id, year, month)
    values (v_user_id, p_year, p_month)
    returning id into v_period_id;
    v_status := 'draft';
  end if;

  if v_status = 'confirmed' then
    return v_period_id;
  end if;

  select id into v_prev_period_id
  from public.budget_periods
  where user_id = v_user_id
    and status = 'confirmed'
    and (year * 12 + month) < (p_year * 12 + p_month)
  order by year desc, month desc
  limit 1;

  if v_prev_period_id is not null then
    -- Carry the mode and percentage forward, not just the dollar amount.
    insert into public.budget_allocations
      (user_id, period_id, category_id, amount_cents, mode, percent_bps)
    select v_user_id, v_period_id, ba.category_id, ba.amount_cents, ba.mode, ba.percent_bps
    from public.budget_allocations ba
    where ba.period_id = v_prev_period_id
      and (ba.amount_cents > 0 or ba.percent_bps > 0)
    on conflict (period_id, category_id) do nothing;
  end if;

  insert into public.goal_contributions (user_id, goal_id, period_id, planned_cents)
  select v_user_id, g.id, v_period_id, g.monthly_contribution_cents
  from public.savings_goals g
  where g.user_id = v_user_id and g.status = 'active'
  on conflict (goal_id, period_id) do nothing;

  -- Weeks in this month, to scale the weekly estimate. Uses actual month
  -- length rather than a flat 4, so a 31-day month forecasts more than a 28.
  v_weeks := extract(day from (make_date(p_year, p_month, 1)
                               + interval '1 month' - interval '1 day'))::numeric / 7.0;

  insert into public.income_forecasts (user_id, period_id, income_source_id, predicted_cents)
  select v_user_id, v_period_id, s.id,
         round(s.weekly_estimate_cents * v_weeks)::bigint
  from public.income_sources s
  where s.user_id = v_user_id and s.active
  on conflict (period_id, income_source_id) do nothing;

  return v_period_id;
end $$;

revoke all on function public.start_month(int, int) from public;
grant execute on function public.start_month(int, int) to authenticated;


-- ==========================================================================
-- 0006_confirmation.sql
-- ==========================================================================

-- ============================================================================
-- Confirmation state — "nothing counts until confirmed"
--
-- Parker's rule: "anything the tool assumes must be confirmed with the user
-- before being officially tracked as a transaction."
--
-- So a transaction is counted by balances, budgets, and net worth only once
-- `confirmed_at` is set. Two things follow:
--
--   * A transaction you TYPE is confirmed on the spot — entering it is the
--     confirmation. Manual entry never lands in a queue.
--   * Anything the app produced — a bank import, a transfer-rule counterpart,
--     an auto-posted recurring bill — starts unconfirmed and counts for
--     nothing until approved.
--
-- Known consequence, accepted deliberately: unconfirmed rows are mostly
-- spending, so balances read HIGH until the queue is cleared. The unconfirmed
-- total is exposed separately (see `pending_summary`) so the UI can always
-- show both numbers rather than a single figure that quietly overstates.
--
-- `source` becomes the permanent record of who created a row — it is never
-- cleared by confirming, so months later you can still tell what you typed
-- from what the app assumed.
-- ============================================================================

-- ─────────────────────────────────────────────────────────────────────────
-- Columns
-- ─────────────────────────────────────────────────────────────────────────
alter table public.transactions
  add column confirmed_at timestamptz;

-- Existing rows: anything not already flagged for review was, in the old
-- model, live and counted — preserve that rather than silently un-counting
-- transactions the user already relied on.
update public.transactions
   set confirmed_at = created_at
 where needs_review = false;

-- One flag, one meaning. Two booleans that can disagree is how a ledger
-- starts lying; `confirmed_at is null` is now the single source of truth.
alter table public.transactions drop column needs_review;

-- 'derived' = the app invented this row (transfer counterpart, auto-posted
-- recurring). Distinct from 'imported', which a bank actually reported.
alter table public.transactions drop constraint transactions_source_consistent;
alter table public.transactions drop constraint transactions_source_check;

alter table public.transactions
  add constraint transactions_source_check
    check (source in ('manual', 'imported', 'derived'));

alter table public.transactions
  add constraint transactions_source_consistent check (
    -- A bank told us about it: must be traceable to the provider account.
    (source = 'imported' and sync_account_id is not null and external_id is not null)
    -- The user typed it, or the app inferred it: no provider identity to carry.
    or (source in ('manual', 'derived') and external_id is null)
  );

create index transactions_unconfirmed_idx
  on public.transactions (user_id, occurred_on desc)
  where confirmed_at is null;

-- ─────────────────────────────────────────────────────────────────────────
-- Typing a transaction confirms it.
-- ─────────────────────────────────────────────────────────────────────────
create or replace function public.confirm_manual_entry()
returns trigger
language plpgsql
as $$
begin
  if new.source = 'manual' and new.confirmed_at is null then
    new.confirmed_at := now();
  end if;
  return new;
end $$;

create trigger transactions_confirm_manual
  before insert on public.transactions
  for each row execute function public.confirm_manual_entry();

-- ─────────────────────────────────────────────────────────────────────────
-- Every derived view now counts confirmed rows only.
--
-- Dropped in dependency order and rebuilt; `budget_plan` feeds the two
-- resolved views, so those go first.
-- ─────────────────────────────────────────────────────────────────────────
drop view public.goal_contribution_resolved;
drop view public.allocation_resolved;
drop view public.budget_plan;
drop view public.period_summary;
drop view public.budget_status;
drop view public.account_balances;

create view public.account_balances
with (security_invoker = on) as
select
  a.id                as account_id,
  a.user_id,
  a.name,
  a.kind,
  public.account_class(a.kind)                            as class,
  a.color,
  a.archived,
  a.credit_limit_cents,
  a.opening_balance_cents,
  a.opening_balance_cents
    + coalesce(sum(t.amount_cents) filter (
        where t.confirmed_at is not null), 0)              as balance_cents,
  -- What the balance WOULD be if everything waiting were approved. Lets the
  -- UI show the gap instead of a single number that overstates.
  a.opening_balance_cents
    + coalesce(sum(t.amount_cents), 0)                     as projected_balance_cents,
  coalesce(sum(t.amount_cents) filter (
      where t.confirmed_at is null), 0)                    as unconfirmed_cents,
  count(t.id) filter (where t.confirmed_at is null)        as unconfirmed_count
from public.accounts a
left join public.transactions t on t.account_id = a.id
group by a.id;

create view public.budget_status
with (security_invoker = on) as
select
  p.id                                    as period_id,
  p.user_id,
  p.year,
  p.month,
  c.id                                    as category_id,
  c.name                                  as category_name,
  c.color,
  coalesce(ba.amount_cents, 0)            as allocated_cents,
  coalesce(-sum(t.amount_cents) filter (
    where t.type = 'expense' and t.confirmed_at is not null
  ), 0)                                   as spent_cents,
  coalesce(ba.amount_cents, 0) + coalesce(sum(t.amount_cents) filter (
    where t.type = 'expense' and t.confirmed_at is not null
  ), 0)                                   as remaining_cents,
  count(t.id) filter (
    where t.type = 'expense' and t.confirmed_at is not null
  )                                       as transaction_count,
  coalesce(-sum(t.amount_cents) filter (
    where t.type = 'expense' and t.confirmed_at is null
  ), 0)                                   as unconfirmed_spent_cents
from public.budget_periods p
join public.categories c
  on c.user_id = p.user_id and c.kind = 'expense' and not c.archived
left join public.budget_allocations ba
  on ba.period_id = p.id and ba.category_id = c.id
left join public.transactions t
  on t.category_id = c.id
 and t.user_id     = p.user_id
 and extract(year  from t.occurred_on) = p.year
 and extract(month from t.occurred_on) = p.month
group by p.id, c.id, ba.amount_cents;

create view public.period_summary
with (security_invoker = on) as
select
  p.id                                        as period_id,
  p.user_id,
  p.year,
  p.month,
  p.status,
  p.notes,
  coalesce((select sum(ba.amount_cents) from public.budget_allocations ba
             where ba.period_id = p.id), 0)   as allocated_cents,
  coalesce((select sum(gc.planned_cents) from public.goal_contributions gc
             where gc.period_id = p.id), 0)   as goals_planned_cents,
  coalesce((select -sum(t.amount_cents) from public.transactions t
             where t.user_id = p.user_id and t.type = 'expense'
               and t.confirmed_at is not null
               and extract(year from t.occurred_on) = p.year
               and extract(month from t.occurred_on) = p.month), 0) as spent_cents,
  coalesce((select sum(t.amount_cents) from public.transactions t
             where t.user_id = p.user_id and t.type = 'income'
               and t.confirmed_at is not null
               and extract(year from t.occurred_on) = p.year
               and extract(month from t.occurred_on) = p.month), 0) as income_cents
from public.budget_periods p;

-- budget_plan: unconfirmed income must not inflate the budget either. Money
-- you haven't acknowledged receiving is not money you can allocate.
create view public.budget_plan
with (security_invoker = on) as
with income as (
  select
    p.id                                          as period_id,
    p.user_id,
    p.year,
    p.month,
    p.status,
    p.income_basis,
    coalesce((select sum(f.predicted_cents) from public.income_forecasts f
               where f.period_id = p.id), 0)      as predicted_income_cents,
    coalesce((select sum(t.amount_cents) from public.transactions t
               where t.user_id = p.user_id and t.type = 'income'
                 and t.confirmed_at is not null
                 and extract(year  from t.occurred_on) = p.year
                 and extract(month from t.occurred_on) = p.month), 0) as actual_income_cents
  from public.budget_periods p
),
effective as (
  select i.*,
    case i.income_basis
      when 'predicted' then i.predicted_income_cents
      when 'actual'    then i.actual_income_cents
      else greatest(i.predicted_income_cents, i.actual_income_cents)
    end as effective_income_cents
  from income i
),
committed as (
  select e.*,
    coalesce((select sum(ba.amount_cents) from public.budget_allocations ba
               where ba.period_id = e.period_id and ba.mode = 'fixed'), 0)
      as fixed_cents,
    coalesce((select sum(gc.planned_cents)
                from public.goal_contributions gc
                join public.savings_goals g on g.id = gc.goal_id
               where gc.period_id = e.period_id and g.funding_mode = 'fixed'), 0)
      as goals_fixed_cents
  from effective e
),
pooled as (
  select c.*,
    greatest(c.effective_income_cents - c.fixed_cents - c.goals_fixed_cents, 0) as pool_cents
  from committed c
),
tier1 as (
  select p.*,
    coalesce((select sum(round(p.pool_cents * ba.percent_bps / 10000.0))
                from public.budget_allocations ba
               where ba.period_id = p.period_id and ba.mode = 'percent_of_pool'), 0)::bigint
      as tier1_cents
  from pooled p
)
select
  t.period_id, t.user_id, t.year, t.month, t.status, t.income_basis,
  t.predicted_income_cents, t.actual_income_cents, t.effective_income_cents,
  t.fixed_cents, t.goals_fixed_cents, t.pool_cents, t.tier1_cents,
  greatest(t.pool_cents - t.tier1_cents, 0) as surplus_cents
from tier1 t;

create view public.allocation_resolved
with (security_invoker = on) as
select
  ba.id                as allocation_id,
  ba.user_id,
  ba.period_id,
  ba.category_id,
  c.name               as category_name,
  c.color,
  ba.mode,
  ba.percent_bps,
  case ba.mode
    when 'fixed' then ba.amount_cents
    when 'percent_of_pool'
      then round(bp.pool_cents * ba.percent_bps / 10000.0)::bigint
    when 'percent_of_surplus'
      then round(bp.surplus_cents * ba.percent_bps / 10000.0)::bigint
  end                  as resolved_cents
from public.budget_allocations ba
join public.categories c  on c.id = ba.category_id
join public.budget_plan bp on bp.period_id = ba.period_id;

create view public.goal_contribution_resolved
with (security_invoker = on) as
select
  gc.id            as contribution_id,
  gc.user_id,
  gc.period_id,
  gc.goal_id,
  g.name           as goal_name,
  g.funding_mode,
  gc.actual_cents,
  case g.funding_mode
    when 'fixed' then gc.planned_cents
    else round(bp.surplus_cents * g.surplus_percent_bps / 10000.0)::bigint
  end              as resolved_planned_cents
from public.goal_contributions gc
join public.savings_goals g on g.id = gc.goal_id
join public.budget_plan bp  on bp.period_id = gc.period_id;

-- ─────────────────────────────────────────────────────────────────────────
-- pending_summary — the "$412.30 unconfirmed · 6 items" line.
-- ─────────────────────────────────────────────────────────────────────────
create view public.pending_summary
with (security_invoker = on) as
select
  t.user_id,
  count(*)                                             as pending_count,
  coalesce(-sum(t.amount_cents) filter (
    where t.type = 'expense'), 0)                      as pending_spending_cents,
  coalesce(sum(t.amount_cents) filter (
    where t.type = 'income'), 0)                       as pending_income_cents,
  coalesce(sum(t.amount_cents), 0)                     as pending_net_cents,
  count(*) filter (where t.source = 'imported')        as pending_imported_count,
  count(*) filter (where t.source = 'derived')         as pending_derived_count,
  min(t.occurred_on)                                   as oldest_pending_on
from public.transactions t
where t.confirmed_at is null
group by t.user_id;

-- ─────────────────────────────────────────────────────────────────────────
-- confirm_transactions — approve one or many, optionally recategorizing.
--
-- Takes an array so "approve all" is one round trip rather than N.
-- Scoped to auth.uid(), so a caller can only ever confirm their own rows.
-- ─────────────────────────────────────────────────────────────────────────
create or replace function public.confirm_transactions(p_ids uuid[])
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_count integer;
begin
  if v_user_id is null then raise exception 'not authenticated'; end if;

  update public.transactions
     set confirmed_at = now()
   where id = any(p_ids)
     and user_id = v_user_id
     and confirmed_at is null;

  get diagnostics v_count = row_count;
  return v_count;
end $$;

revoke all on function public.confirm_transactions(uuid[]) from public;
grant execute on function public.confirm_transactions(uuid[]) to authenticated;


-- ==========================================================================
-- 0008_bank_balance_authoritative.sql
-- ==========================================================================

-- ============================================================================
-- The bank's reported balance is authoritative for synced accounts.
--
-- Supersedes part of docs/SPEC.md §4 ("balance is never stored"). That rule was
-- right when every transaction was typed by hand: the ledger was the only
-- record, so deriving from it could not disagree with reality.
--
-- It stopped being right once two things were true:
--   * We deliberately DON'T import full history (Parker: "i dont need 90 days
--     of past items as long as the total is up to date"), so the ledger is
--     knowingly incomplete.
--   * SimpleFIN reports the real balance on every sync.
--
-- Deriving $304 from a partial ledger while the bank says $389 isn't caution,
-- it's being confidently wrong. When an authoritative source exists, use it.
--
-- The derived figure is kept alongside as `ledger_balance_cents` — the gap
-- between the two is a useful signal (missing or unconfirmed transactions),
-- just not the headline number.
-- ============================================================================

drop view public.account_balances;

create view public.account_balances
with (security_invoker = on) as
with ledger as (
  select
    t.account_id,
    sum(t.amount_cents) filter (where t.confirmed_at is not null) as confirmed_cents,
    sum(t.amount_cents)                                            as all_cents,
    sum(t.amount_cents) filter (where t.confirmed_at is null)      as unconfirmed_cents,
    count(*) filter (where t.confirmed_at is null)                 as unconfirmed_count
  from public.transactions t
  group by t.account_id
),
reported as (
  -- Most recent reported balance per mapped account. An account could in
  -- principle be mapped from more than one provider account; take the freshest.
  select distinct on (sa.account_id)
    sa.account_id,
    sa.reported_balance_cents,
    sa.reported_at
  from public.sync_accounts sa
  where sa.account_id is not null
    and sa.reported_balance_cents is not null
    and not sa.ignored
  order by sa.account_id, sa.reported_at desc nulls last
)
select
  a.id                                    as account_id,
  a.user_id,
  a.name,
  a.kind,
  public.account_class(a.kind)            as class,
  a.color,
  a.archived,
  a.credit_limit_cents,
  a.opening_balance_cents,

  -- THE number shown everywhere: the bank's if we have one, else the ledger's.
  coalesce(
    r.reported_balance_cents,
    a.opening_balance_cents + coalesce(l.confirmed_cents, 0)
  )                                       as balance_cents,

  -- Kept for cross-checking and for manual accounts.
  a.opening_balance_cents + coalesce(l.confirmed_cents, 0) as ledger_balance_cents,
  r.reported_balance_cents,
  r.reported_at,
  (r.reported_balance_cents is not null)  as is_synced,

  -- How far the ledger has drifted from the bank. Non-zero means transactions
  -- are missing, unconfirmed, or duplicated — worth surfacing, not hiding.
  case when r.reported_balance_cents is null then 0
       else r.reported_balance_cents
            - (a.opening_balance_cents + coalesce(l.confirmed_cents, 0))
  end                                     as drift_cents,

  a.opening_balance_cents + coalesce(l.all_cents, 0)       as projected_balance_cents,
  coalesce(l.unconfirmed_cents, 0)                         as unconfirmed_cents,
  coalesce(l.unconfirmed_count, 0)                         as unconfirmed_count
from public.accounts a
left join ledger   l on l.account_id = a.id
left join reported r on r.account_id = a.id;


-- ==========================================================================
-- 0009_category_naming.sql
-- ==========================================================================

-- ============================================================================
-- Category names: unique per user PER KIND, and only among visible categories.
--
-- The original constraint was unique (user_id, name), which had two problems
-- the moment categories became editable:
--
--   * A hidden category kept its name reserved forever. Hide "Gas", try to add
--     "Gas" back, and you get a duplicate-key error about a category you can't
--     even see.
--   * "Tips" could not exist as both a spending and an income category, even
--     though those are unrelated things that happen to share a word.
--
-- Case-insensitive too: "Food" and "food" are the same category to a person,
-- and letting both exist produces two buckets that silently split a budget.
-- ============================================================================

alter table public.categories drop constraint categories_user_id_name_key;

create unique index categories_user_name_kind_active
  on public.categories (user_id, lower(trim(name)), kind)
  where not archived;


-- ==========================================================================
-- 0010_manual_balance_override.sql
-- ==========================================================================

-- ============================================================================
-- Let the user override a stale bank balance.
--
-- 0008 made the bank's reported balance authoritative, which was right — but
-- it left no way out when the FEED itself goes stale. SimpleFIN's Citi
-- connection froze on Aug 2 while the real balance moved from $304.85 to
-- $414.58, and nothing in the app could correct it: reconciling wrote a ledger
-- adjustment that the bank figure then overrode.
--
-- So the rule becomes "the most recent authoritative statement wins", and a
-- person reading their own statement counts as authoritative. If Parker enters
-- a balance today and the bank last reported two days ago, his number is used —
-- until the feed catches up and reports something newer than his entry, at
-- which point the bank takes over again automatically.
--
-- No flag to unset, nothing to remember. Freshness decides.
-- ============================================================================

alter table public.accounts
  add column manual_balance_cents bigint,
  add column manual_balance_at    timestamptz;

alter table public.accounts
  add constraint accounts_manual_balance_paired check (
    (manual_balance_cents is null and manual_balance_at is null)
    or (manual_balance_cents is not null and manual_balance_at is not null)
  );

drop view public.account_balances;

create view public.account_balances
with (security_invoker = on) as
with ledger as (
  select
    t.account_id,
    sum(t.amount_cents) filter (where t.confirmed_at is not null) as confirmed_cents,
    sum(t.amount_cents)                                            as all_cents,
    sum(t.amount_cents) filter (where t.confirmed_at is null)      as unconfirmed_cents,
    count(*) filter (where t.confirmed_at is null)                 as unconfirmed_count
  from public.transactions t
  group by t.account_id
),
reported as (
  select distinct on (sa.account_id)
    sa.account_id,
    sa.reported_balance_cents,
    sa.reported_at
  from public.sync_accounts sa
  where sa.account_id is not null
    and sa.reported_balance_cents is not null
    and not sa.ignored
  order by sa.account_id, sa.reported_at desc nulls last
),
chosen as (
  select
    a.id as account_id,
    -- Whichever statement is newer: the bank's, or the user's.
    case
      when a.manual_balance_at is not null
       and (r.reported_at is null or a.manual_balance_at > r.reported_at)
        then a.manual_balance_cents
      else r.reported_balance_cents
    end as authoritative_cents,
    case
      when a.manual_balance_at is not null
       and (r.reported_at is null or a.manual_balance_at > r.reported_at)
        then a.manual_balance_at
      else r.reported_at
    end as authoritative_at,
    case
      when a.manual_balance_at is not null
       and (r.reported_at is null or a.manual_balance_at > r.reported_at)
        then 'you'
      when r.reported_balance_cents is not null then 'bank'
      else 'ledger'
    end as balance_source
  from public.accounts a
  left join reported r on r.account_id = a.id
)
select
  a.id                                    as account_id,
  a.user_id,
  a.name,
  a.kind,
  public.account_class(a.kind)            as class,
  a.color,
  a.archived,
  a.credit_limit_cents,
  a.opening_balance_cents,

  coalesce(
    c.authoritative_cents,
    a.opening_balance_cents + coalesce(l.confirmed_cents, 0)
  )                                       as balance_cents,

  c.balance_source,
  c.authoritative_at                      as reported_at,
  r.reported_balance_cents,
  (r.reported_balance_cents is not null)  as is_synced,

  a.opening_balance_cents + coalesce(l.confirmed_cents, 0) as ledger_balance_cents,

  case when c.authoritative_cents is null then 0
       else c.authoritative_cents
            - (a.opening_balance_cents + coalesce(l.confirmed_cents, 0))
  end                                     as drift_cents,

  a.opening_balance_cents + coalesce(l.all_cents, 0)       as projected_balance_cents,
  coalesce(l.unconfirmed_cents, 0)                         as unconfirmed_cents,
  coalesce(l.unconfirmed_count, 0)                         as unconfirmed_count
from public.accounts a
left join ledger   l on l.account_id = a.id
left join reported r on r.account_id = a.id
left join chosen   c on c.account_id = a.id;

-- ─────────────────────────────────────────────────────────────────────────
-- set_account_balance — "the bank actually shows this right now".
-- ─────────────────────────────────────────────────────────────────────────
create or replace function public.set_account_balance(
  p_account_id uuid,
  p_balance_cents bigint
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare v_user_id uuid := auth.uid();
begin
  if v_user_id is null then raise exception 'not authenticated'; end if;

  update public.accounts
     set manual_balance_cents = p_balance_cents,
         manual_balance_at    = now(),
         updated_at           = now()
   where id = p_account_id and user_id = v_user_id;

  if not found then raise exception 'no such account'; end if;
end $$;

revoke all on function public.set_account_balance(uuid, bigint) from public;
grant execute on function public.set_account_balance(uuid, bigint) to authenticated;


-- ==========================================================================
-- 0011_transaction_rules.sql
-- ==========================================================================

-- ============================================================================
-- Rules you can actually set: "always treat X as Y".
--
-- Parker: "if my paycheck comes in on my SoFi account every month listed as
-- 'Paycheck from Job' I want to be able to flag that and auto add it as income
-- ... if there is a specific named charge each month I want to flag that as
-- something - like utilities."
--
-- `merchant_rules` already existed but was too weak for this:
--
--   * It could only set a CATEGORY, never the type — so it could not say
--     "this is income" or, just as importantly, "this is a card payment, never
--     income".
--   * It was only ever written implicitly, as a side effect of typing a
--     transaction by hand. There was no way to state a rule outright.
--
-- So: rules gain an explicit type, and a category becomes optional (an
-- adjustment has none by design). Everything else about matching is unchanged.
-- ============================================================================

alter table public.merchant_rules
  add column transaction_type text
    check (transaction_type in ('expense', 'income', 'adjustment')),
  -- A rule the user stated outright is stronger evidence than one inferred
  -- from a single manual entry, and shouldn't be quietly overwritten by it.
  add column is_explicit boolean not null default false,
  add column created_at timestamptz not null default now();

alter table public.merchant_rules
  alter column category_id drop not null;

-- An adjustment carries no category; anything else must have one.
alter table public.merchant_rules
  add constraint merchant_rules_category_matches_type check (
    (transaction_type = 'adjustment' and category_id is null)
    or (transaction_type is distinct from 'adjustment' and category_id is not null)
  );

-- Backfill: existing rules were all category rules, and their kind tells us
-- which direction of money they described.
update public.merchant_rules mr
   set transaction_type = case when c.kind = 'income' then 'income' else 'expense' end
  from public.categories c
 where c.id = mr.category_id
   and mr.transaction_type is null;

create index merchant_rules_user_idx on public.merchant_rules (user_id);


-- ==========================================================================
-- 0012_expected_spare.sql
-- ==========================================================================

-- ============================================================================
-- A rough "how much is usually left over each month".
--
-- Needed so a percentage-funded goal can be shown in real money before it has
-- any history. "5% of spare" means nothing on its own; "5% of spare — about
-- $32/month, which reaches $14,000 in 437 months" is a decision you can make.
--
-- Deliberately a user estimate rather than a computed figure: the computed
-- surplus only exists once a month's budget is set up, and is $0 before then,
-- which would make every percentage look worthless at exactly the moment
-- someone is trying to plan with it.
-- ============================================================================

alter table public.profiles
  add column expected_spare_cents bigint not null default 0
    check (expected_spare_cents >= 0);


-- ==========================================================================
-- 0013_rule_account_scope.sql
-- ==========================================================================

-- Scope a rule to one account.
--
-- `merchant_rules.account_id` has existed since 0001 but nothing ever used it,
-- and `unique (user_id, match_text)` made it unusable anyway: "Deposit" could
-- only exist once per user, so it could not mean a paycheck in SoFi and
-- something else in BMO.
--
-- Parker's case: "if you see these words IN THIS ACCOUNT". Without scoping, one
-- rule has to be right everywhere, which pushes match text toward being so
-- specific it turns brittle.
--
-- A null account_id means "any account" — the general rule. Postgres treats
-- nulls as distinct in unique constraints, which would allow unlimited
-- duplicate general rules, so the index coalesces to a sentinel uuid instead.

alter table public.merchant_rules
  drop constraint if exists merchant_rules_user_id_match_text_key;

create unique index if not exists merchant_rules_user_match_account
  on public.merchant_rules (
    user_id,
    match_text,
    coalesce(account_id, '00000000-0000-0000-0000-000000000000'::uuid)
  );

-- Matching reads by user and account on every import.
create index if not exists merchant_rules_user_account_idx
  on public.merchant_rules (user_id, account_id);


-- ==========================================================================
-- 0014_account_only_rules.sql
-- ==========================================================================

-- Rules that key on the account rather than the description.
--
-- Parker: "if a payment goes to this account it is always investment."
--
-- Until now every rule needed text to match on, which forced a guess about how
-- the bank words a transfer into a brokerage. But the meaningful fact isn't the
-- wording — it's the destination. Money arriving in the investment account is a
-- contribution whatever the description says.
--
-- Two changes make that expressible:
--
--   * match_text becomes optional. A rule with an account and no text matches
--     everything in that account.
--   * rules gain a direction. "Goes TO this account" must not also capture
--     money coming out of it — a withdrawal is not a contribution.
--
-- A rule with neither text nor an account would match every transaction the
-- user has, so that combination is rejected outright.

alter table public.merchant_rules
  alter column match_text drop not null;

alter table public.merchant_rules
  add column if not exists direction text
    check (direction in ('inflow', 'outflow'));

comment on column public.merchant_rules.direction is
  'inflow = money into the account, outflow = money out. Null matches either.';

-- Belt and braces: a rule has to be about *something*.
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'merchant_rules_has_a_subject'
      and conrelid = 'public.merchant_rules'::regclass
  ) then
    alter table public.merchant_rules
      add constraint merchant_rules_has_a_subject check (
        match_text is not null or account_id is not null
      );
  end if;
end $$;

-- The old index assumed match_text was always present. Nulls in either column
-- now stand for "anything", so both are coalesced to a sentinel — otherwise
-- Postgres treats each null as distinct and duplicate rules pile up silently.
drop index if exists merchant_rules_user_match_account;

create unique index if not exists merchant_rules_user_subject
  on public.merchant_rules (
    user_id,
    coalesce(match_text, ''),
    coalesce(account_id, '00000000-0000-0000-0000-000000000000'::uuid),
    coalesce(direction, 'any')
  );


-- ==========================================================================
-- 0015_rule_conflict_target.sql
-- ==========================================================================

-- Make the rule uniqueness index usable as an ON CONFLICT target.
--
-- BUG THIS FIXES
--
-- 0013 and 0014 enforced uniqueness with an *expression* index:
--
--   create unique index ... on merchant_rules (
--     user_id, coalesce(match_text, ''), coalesce(account_id, <sentinel>), ...)
--
-- The coalesce was there because Postgres treats NULLs as distinct in a unique
-- index, so without it you could store the same general rule unlimited times.
-- That part was right. What it broke is upserts: `ON CONFLICT (user_id,
-- match_text, account_id, direction)` names plain columns, and Postgres cannot
-- match a column list against an index built on expressions. Saving any rule
-- failed with:
--
--   there is no unique or exclusion constraint matching the ON CONFLICT
--   specification
--
-- NULLS NOT DISTINCT (Postgres 15+) expresses the same intent directly: plain
-- columns, with NULLs compared as equal. It both keeps duplicates out and works
-- as a conflict target.

drop index if exists merchant_rules_user_subject;
drop index if exists merchant_rules_user_match_account;

create unique index if not exists merchant_rules_user_subject
  on public.merchant_rules (user_id, match_text, account_id, direction)
  nulls not distinct;
