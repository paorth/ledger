-- ============================================================================
-- Rules you can actually set: "always treat X as Y".
--
-- Parker: "if my paycheck comes in on my SoFi account every month listed as
-- 'Paycheck from Job' I want to be able to flag that and auto add it as income
-- ... if there is a specific named charge each month I want to flag that as
-- something - like utilities."
--
-- `merchant_rules` already existed but was too weak for this:
--
--   * It could only set a CATEGORY, never the type — so it could not say
--     "this is income" or, just as importantly, "this is a card payment, never
--     income".
--   * It was only ever written implicitly, as a side effect of typing a
--     transaction by hand. There was no way to state a rule outright.
--
-- So: rules gain an explicit type, and a category becomes optional (an
-- adjustment has none by design). Everything else about matching is unchanged.
-- ============================================================================

alter table public.merchant_rules
  add column transaction_type text
    check (transaction_type in ('expense', 'income', 'adjustment')),
  -- A rule the user stated outright is stronger evidence than one inferred
  -- from a single manual entry, and shouldn't be quietly overwritten by it.
  add column is_explicit boolean not null default false,
  add column created_at timestamptz not null default now();

alter table public.merchant_rules
  alter column category_id drop not null;

-- An adjustment carries no category; anything else must have one.
alter table public.merchant_rules
  add constraint merchant_rules_category_matches_type check (
    (transaction_type = 'adjustment' and category_id is null)
    or (transaction_type is distinct from 'adjustment' and category_id is not null)
  );

-- Backfill: existing rules were all category rules, and their kind tells us
-- which direction of money they described.
update public.merchant_rules mr
   set transaction_type = case when c.kind = 'income' then 'income' else 'expense' end
  from public.categories c
 where c.id = mr.category_id
   and mr.transaction_type is null;

create index merchant_rules_user_idx on public.merchant_rules (user_id);
