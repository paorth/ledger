-- Scope a rule to one account.
--
-- `merchant_rules.account_id` has existed since 0001 but nothing ever used it,
-- and `unique (user_id, match_text)` made it unusable anyway: "Deposit" could
-- only exist once per user, so it could not mean a paycheck in SoFi and
-- something else in BMO.
--
-- Parker's case: "if you see these words IN THIS ACCOUNT". Without scoping, one
-- rule has to be right everywhere, which pushes match text toward being so
-- specific it turns brittle.
--
-- A null account_id means "any account" — the general rule. Postgres treats
-- nulls as distinct in unique constraints, which would allow unlimited
-- duplicate general rules, so the index coalesces to a sentinel uuid instead.

alter table public.merchant_rules
  drop constraint if exists merchant_rules_user_id_match_text_key;

create unique index if not exists merchant_rules_user_match_account
  on public.merchant_rules (
    user_id,
    match_text,
    coalesce(account_id, '00000000-0000-0000-0000-000000000000'::uuid)
  );

-- Matching reads by user and account on every import.
create index if not exists merchant_rules_user_account_idx
  on public.merchant_rules (user_id, account_id);
