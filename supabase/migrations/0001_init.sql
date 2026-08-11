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
