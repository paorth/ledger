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
