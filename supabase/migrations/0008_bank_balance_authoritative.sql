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
