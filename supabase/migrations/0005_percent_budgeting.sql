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
