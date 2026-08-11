-- ============================================================================
-- Category names: unique per user PER KIND, and only among visible categories.
--
-- The original constraint was unique (user_id, name), which had two problems
-- the moment categories became editable:
--
--   * A hidden category kept its name reserved forever. Hide "Gas", try to add
--     "Gas" back, and you get a duplicate-key error about a category you can't
--     even see.
--   * "Tips" could not exist as both a spending and an income category, even
--     though those are unrelated things that happen to share a word.
--
-- Case-insensitive too: "Food" and "food" are the same category to a person,
-- and letting both exist produces two buckets that silently split a budget.
-- ============================================================================

alter table public.categories drop constraint categories_user_id_name_key;

create unique index categories_user_name_kind_active
  on public.categories (user_id, lower(trim(name)), kind)
  where not archived;
