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
