-- Make the rule uniqueness index usable as an ON CONFLICT target.
--
-- BUG THIS FIXES
--
-- 0013 and 0014 enforced uniqueness with an *expression* index:
--
--   create unique index ... on merchant_rules (
--     user_id, coalesce(match_text, ''), coalesce(account_id, <sentinel>), ...)
--
-- The coalesce was there because Postgres treats NULLs as distinct in a unique
-- index, so without it you could store the same general rule unlimited times.
-- That part was right. What it broke is upserts: `ON CONFLICT (user_id,
-- match_text, account_id, direction)` names plain columns, and Postgres cannot
-- match a column list against an index built on expressions. Saving any rule
-- failed with:
--
--   there is no unique or exclusion constraint matching the ON CONFLICT
--   specification
--
-- NULLS NOT DISTINCT (Postgres 15+) expresses the same intent directly: plain
-- columns, with NULLs compared as equal. It both keeps duplicates out and works
-- as a conflict target.

drop index if exists merchant_rules_user_subject;
drop index if exists merchant_rules_user_match_account;

create unique index if not exists merchant_rules_user_subject
  on public.merchant_rules (user_id, match_text, account_id, direction)
  nulls not distinct;
