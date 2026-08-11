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
