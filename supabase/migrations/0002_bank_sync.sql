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
