-- ============================================================================
-- CATCH-UP SCRIPT — migrations 0009 through 0013, in one safe pass.
--
-- Every step is guarded, so running this when some of it is already applied is
-- harmless: existing columns, constraints and indexes are skipped rather than
-- raising. Safe to run twice.
--
--   0009  category names: per-kind, case-insensitive, hidden names freed
--   0010  manual balance override when a bank feed goes stale
--   0011  transaction rules that can set TYPE, not just category
--   0012  the user's estimate of typical monthly leftovers
--   0013  rules can be pinned to a single account
-- ============================================================================

-- ─────────────────────────────────────────────────────────────────────────
-- 0009 — category naming
-- ─────────────────────────────────────────────────────────────────────────
do $$
begin
  if exists (
    select 1 from pg_constraint
    where conname = 'categories_user_id_name_key'
      and conrelid = 'public.categories'::regclass
  ) then
    alter table public.categories drop constraint categories_user_id_name_key;
  end if;
end $$;

create unique index if not exists categories_user_name_kind_active
  on public.categories (user_id, lower(trim(name)), kind)
  where not archived;

-- ─────────────────────────────────────────────────────────────────────────
-- 0010 — manual balance override
-- ─────────────────────────────────────────────────────────────────────────
alter table public.accounts
  add column if not exists manual_balance_cents bigint,
  add column if not exists manual_balance_at    timestamptz;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'accounts_manual_balance_paired'
      and conrelid = 'public.accounts'::regclass
  ) then
    alter table public.accounts
      add constraint accounts_manual_balance_paired check (
        (manual_balance_cents is null and manual_balance_at is null)
        or (manual_balance_cents is not null and manual_balance_at is not null)
      );
  end if;
end $$;

drop view if exists public.account_balances;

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

-- ─────────────────────────────────────────────────────────────────────────
-- 0011 — transaction rules that can set the TYPE
-- ─────────────────────────────────────────────────────────────────────────
alter table public.merchant_rules
  add column if not exists transaction_type text,
  add column if not exists is_explicit boolean not null default false,
  add column if not exists created_at timestamptz not null default now();

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'merchant_rules_transaction_type_check'
      and conrelid = 'public.merchant_rules'::regclass
  ) then
    alter table public.merchant_rules
      add constraint merchant_rules_transaction_type_check
      check (transaction_type in ('expense', 'income', 'adjustment'));
  end if;
end $$;

alter table public.merchant_rules alter column category_id drop not null;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'merchant_rules_category_matches_type'
      and conrelid = 'public.merchant_rules'::regclass
  ) then
    alter table public.merchant_rules
      add constraint merchant_rules_category_matches_type check (
        (transaction_type = 'adjustment' and category_id is null)
        or (transaction_type is distinct from 'adjustment' and category_id is not null)
      );
  end if;
end $$;

-- Existing rules were all category rules; their kind says which direction.
update public.merchant_rules mr
   set transaction_type = case when c.kind = 'income' then 'income' else 'expense' end
  from public.categories c
 where c.id = mr.category_id
   and mr.transaction_type is null;

create index if not exists merchant_rules_user_idx on public.merchant_rules (user_id);

-- ─────────────────────────────────────────────────────────────────────────
-- 0012 — the user's estimate of typical monthly leftovers
-- ─────────────────────────────────────────────────────────────────────────
alter table public.profiles
  add column if not exists expected_spare_cents bigint not null default 0;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'profiles_expected_spare_cents_check'
      and conrelid = 'public.profiles'::regclass
  ) then
    alter table public.profiles
      add constraint profiles_expected_spare_cents_check
      check (expected_spare_cents >= 0);
  end if;
end $$;

-- ─────────────────────────────────────────────────────────────────────────
-- 0013 — a rule can be pinned to one account
--
-- `account_id` has been on this table since 0001 but nothing used it, and the
-- old unique constraint made it useless anyway: "Deposit" could exist only once
-- per user, so it couldn't mean a paycheck in SoFi and something else in BMO.
-- Null account_id = applies anywhere; the sentinel keeps Postgres from treating
-- those nulls as distinct and allowing unlimited duplicate general rules.
-- ─────────────────────────────────────────────────────────────────────────
alter table public.merchant_rules
  drop constraint if exists merchant_rules_user_id_match_text_key;

create unique index if not exists merchant_rules_user_match_account
  on public.merchant_rules (
    user_id,
    match_text,
    coalesce(account_id, '00000000-0000-0000-0000-000000000000'::uuid)
  );

create index if not exists merchant_rules_user_account_idx
  on public.merchant_rules (user_id, account_id);

-- ─────────────────────────────────────────────────────────────────────────
-- Confirm what landed.
-- ─────────────────────────────────────────────────────────────────────────
select
  (select count(*) from information_schema.columns
    where table_name = 'accounts' and column_name = 'manual_balance_cents')      as "0010 override",
  (select count(*) from information_schema.columns
    where table_name = 'merchant_rules' and column_name = 'transaction_type')    as "0011 rules",
  (select count(*) from information_schema.columns
    where table_name = 'profiles' and column_name = 'expected_spare_cents')      as "0012 spare",
  (select count(*) from pg_indexes
    where indexname = 'categories_user_name_kind_active')                        as "0009 categories",
  (select count(*) from pg_indexes
    where indexname = 'merchant_rules_user_match_account')                       as "0013 rule scope";
