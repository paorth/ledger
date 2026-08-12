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
