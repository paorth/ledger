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
