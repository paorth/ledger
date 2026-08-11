# Family Finance Tracker — Spec & North Star

A personal finance web app: automatic bank sync plus manual entry, percent-based
budgeting, and savings goals. Built to replace a personal finance spreadsheet,
and to be handed to family members as their own private copy.

**Status:** live and in daily use since 2026-08-05. Design decisions below are
still binding; §2 is the record of what's settled and why.

This file holds *rationale*. For what's built vs. outstanding see `REQUESTS.md`;
for what's applied to the database see `MIGRATIONS.md`; to pick up cold, read
`HANDOFF.md` first.

---

## 1. North star

> Replace the spreadsheet with something that is *faster to enter on a phone*,
> *impossible to get out of balance*, and *safe to hand to family*.

The spreadsheet already models the right things. This is not a redesign of
the original author's system — it's the same system with the manual bookkeeping removed.

---

## 2. LOCKED DECISIONS

These are settled. Reopen only deliberately.

| # | Decision | Locked | Why |
|---|---|---|---|
| 1 | ~~**Manual entry only.**~~ **SUPERSEDED by #8 on 2026-08-04.** | 2026-08-03 | Original reasoning: no third party ever touches family bank credentials. this was later reversed — he wants every purchase tracked automatically. |
| 2 | **Separate logins, one app.** Each person's data fully isolated — the original author cannot see his brother's books, and vice versa. | 2026-08-03 | It's a *template*, not a shared ledger. Sharing can be added later; isolation is the safe default. |
| 3 | **Netlify (frontend) + Supabase (Postgres + Auth).** Free tier. | 2026-08-03 | Free HTTPS + subdomain. Managed auth is the decisive factor — hand-rolled login is the riskiest code in a finance app. |
| 4 | **Installable PWA, not a native app.** | 2026-08-03 | Home-screen icon and offline entry with no App Store review and no $99/yr Apple fee. |
| 5 | **Money stored as integer cents.** Never floats. | 2026-08-03 | `0.1 + 0.2 != 0.3` in floating point. Rounding drift in a ledger is unacceptable. |
| 6 | **Income is a transaction type, not a category.** | 2026-08-03 | The sheet's `Deposited` category holds negative numbers, which is why its totals read as negative. |
| 7 | **Balance adjustments are first-class.** | 2026-08-03 | Replaces the sheet's manual `Balancing` rows (six on 6/22 alone). |
| 8 | **Bank sync via SimpleFIN Bridge**, supersedes #1. Manual entry stays alongside it. | 2026-08-04 | $1.50/mo flat (or $15/yr), up to 25 institutions, ~daily refresh — verified current. No vendor application, and **no app-wide secret**: each user holds their own SimpleFIN account and hands the app a token. Plaid was rejected: it doesn't publish Transactions pricing at all, and it would put every family member's connection under one developer agreement of mine. |
| 9 | **Imported transactions land in an `Uncategorized` category** — the category constraint is NOT relaxed. *(The original `needs_review` flag was replaced by #15's `confirmed_at` on 2026-08-05; the rest stands.)* | 2026-08-04 | Weakening an invariant to fit a new data source is how ledgers start drifting. Budget math and sign constraints keep working untouched. |
| 11 | **A month is a draft until confirmed.** Pre-filled from the last *confirmed* month; confirming locks it as the plan of record. | 2026-08-04 | Replaces the sheet's "Save Budget" button. Original request: "I want a notification to go into the app and confirm budgeting plan for the month" — similar each month, but sometimes higher for a trip or purchase. |
| 12 | **No rollover of unspent allocations.** | 2026-08-04 | an explicit product call, and it matches the sheet. Unallocated categories are also allowed — a $0 category is not an error. |
| 13 | **Savings goals are budget lines.** Monthly contribution set by slider, planned at month start, actual adjusted at month end. Progress = sum of actuals, never stored. | 2026-08-04 | Original request: "say I want to buy a bike, I tell the tool... choose a slider for how much a month... then at the end of the month I can adjust." A goal created mid-month joins the open month, but never rewrites a confirmed one. |
| 14 | **The app CANNOT move money between banks.** It computes what to transfer from one account to another; the user (or a standing bank transfer) does it. | 2026-08-04 | SimpleFIN is read-only, and ACH origination requires being a licensed money transmitter. Automated inter-bank transfers were wanted so cash could sit in a high-yield account; the achievable version is telling you the number. |
| 10 | **Access tokens are write-only from the client.** `sync_credentials` has RLS enabled and *no policies*; only the sync Edge Function (service role) can read it. | 2026-08-04 | Nothing in the UI needs the token. A token that never reaches a browser cannot leak from one. Users save and rotate it through a `security definer` function. |
| 15 | **Nothing counts until confirmed.** Anything the app creates or imports carries `confirmed_at = null` and is excluded from every balance and budget total. A `*` marks unconfirmed; `⇅`/`⌁` permanently record that a row was imported or app-created. Typing a transaction confirms it immediately. | 2026-08-05 | Original request: *"nothing should count until confirmed... I just want a way to know if it was assumed or not."* Pre-filled assumptions are welcome — silently counting them is not. The provenance marker is permanent because "did I type this or did the app?" stays useful long after approval. |
| 16 | **No receipt capture or photos.** | 2026-08-05 | cancelled: *"lets do no reciepts right now - no pictures at least."* OCR meant a paid API. Revisit only if he asks. |
| 17 | **Where a bank reports a balance, the bank is right.** That figure is the headline; the derived ledger total is still computed and the gap shown as drift. | 2026-08-06 | Original request: *"The whole point is that the bank is right though."* A derived balance that disagrees with his banking app is the app being wrong, however principled the derivation. This is the one scoped exception to "never store a total". |
| 18 | **Freshest source wins, either direction.** If he enters a balance more recently than the bank last reported, his number takes over — until the bank reports again, at which point it takes back over automatically. | 2026-08-09 | An escape hatch for a frozen feed (SimpleFIN's Citi feed stuck for days). Deliberately not a workflow: regular use means the feed is broken, and *that* is the bug to fix. |
| 19 | **Money arriving is not income unless a rule says so.** Unmatched incoming money defaults to `adjustment`. | 2026-08-08 | Original request: *"dont count it as income unless its a paycheck."* Refunds, transfers in, and Venmo repayments would otherwise inflate income and, through percent budgeting, inflate every allocation derived from it. |
| 20 | **A goal contribution is constrained to what actually reaches the target.** The slider's floor is `cost ÷ months remaining`; free-text entry is not offered. Percent-of-spare mode requires his own estimate of monthly leftovers, so a percentage can be shown as real dollars and checked against the date. | 2026-08-09 | Original request: *"$2000 that needs to get payed in 3 months - I cant choose to pay less than 666.67."* A goal you can under-fund silently is a goal that quietly misses its date. |

### Explicitly rejected

- **Claude Artifact / localStorage** (the Dial Journal coffee-log pattern) —
  data lives only in one browser on one device, and the login is hardcoded in
  page source. Fine for a coffee log; disqualifying for multi-device,
  multi-user financial data.
- **Netlify alone** — static file host, no database. It serves the app; it
  cannot remember anything.
- **Freenom / nip.io free domains** — dead registrar and shared rate limits.
  Netlify's free `*.netlify.app` subdomain supersedes the need.

### Open

- Domain name. Starting on a free `*.netlify.app` subdomain. Swapping later is a
  ~10 minute change; nothing in the app depends on the hostname.

---

## 3. What the spreadsheet does today

Three sheets, mapped to their replacements:

| Sheet | Contents | Replaced by |
|---|---|---|
| **TransactionTracker** | Date, Category, Amount, Checking, Description, Notes, Transaction #, Card Used | `transactions` table + Ledger screen |
| **AllocationRecords** | Per-month allocation for each category, Deposited, Spending Difference, Notes | `budget_allocations` + `budget_periods` + Budget screen |
| **Budgeting** | Live balances, credit lines, spent/allocated/left per category, income by employer vs goal | Dashboard screen (all derived, nothing stored) |

**Accounts in use:** a checking account, a savings account, a cash/tips account,
and two credit cards.

**Categories in use:** Rent, Food, Personal, Investments, Utilities,
Transportation, Tuition (+ `Deposited` → becomes income, `Balancing` → becomes
adjustments).

**Income sources:** several hourly jobs — tracked against an annual goal.

### Problems being fixed

1. `Deposited` is a spending category holding negative amounts.
2. `Balancing` rows are hand-computed reconciliation.
3. Transaction numbers are manual and have already drifted (row 381 → id 435).
4. Miscategorization is silent — a $9.49 coffee sits filed under Rent, forever.
5. Net worth is a single formula for *today*; there is no history.
6. Unusable on a phone, which is why entry lags and months get "weird."

---

## 4. Data model

All money is `integer` **cents**. All tables carry `user_id` and are protected
by row-level security.

### `profiles`
One row per user, created on signup. Display name, currency, annual income goal,
timezone.

### `accounts`
| field | notes |
|---|---|
| `name` | "Checking", "Visa" |
| `kind` | `checking` \| `savings` \| `cash` \| `credit_card` \| `investment` \| `loan` |
| `class` | derived: `asset` or `liability` |
| `opening_balance_cents` | balance before the first tracked transaction |
| `credit_limit_cents` | liabilities only — powers the "credit line" display |
| `color`, `archived`, `sort_order` | |

**Balance is never stored.** It is always
`opening_balance + sum(transactions.amount_cents)`. This is the single most
important rule in the schema: a stored balance is a number that can disagree
with the ledger, and reconciling those two is exactly the manual work being
eliminated.

**Sign convention:** `amount_cents` is positive when money moves *into* the
account, negative when it moves *out*. Uniform across asset and liability
accounts. A credit-card purchase is negative, so the card's balance goes
negative, and the amount owed is simply its negation. Net worth is the plain
sum of every account balance — liabilities subtract themselves.

### `categories`
Name, `kind` (`expense` | `income`), color, icon, `archived`, `sort_order`.
Seeded from a template on signup so family members don't start empty.

### `transactions`
| field | notes |
|---|---|
| `account_id` | required |
| `category_id` | required for expense/income, null for transfer/adjustment |
| `type` | `expense` \| `income` \| `transfer` \| `adjustment` |
| `amount_cents` | signed, per the convention above |
| `occurred_on` | date |
| `description`, `notes` | |
| `transfer_group_id` | pairs the two rows of a transfer |
| `reconciliation_id` | set on adjustment rows |
| `recurring_rule_id` | set when auto-posted |

A **transfer** writes two rows sharing a `transfer_group_id` — money out of one
account, into another. It touches no category and never counts as spending.
This is what the sheet's `Balancing` rows were approximating by hand.

### `budget_periods` / `budget_allocations`
`budget_periods`: one row per user per month, holding the free-text `notes`
field carried over from AllocationRecords ("Bought the mini cooper this month...").
`budget_allocations`: one row per category per month with `amount_cents`.

Spent, allocated, and remaining are **computed from transactions at read time**,
never stored — same reasoning as balances.

### `reconciliations`
User states the real balance an account shows; the app computes the delta and
writes a single `adjustment` transaction. Stores `statement_balance_cents`,
`computed_balance_cents`, `occurred_on`.

### `merchant_rules`
`match_text` → a **category and/or a transaction type**, with a `hit_count`.
Two ways in: learned implicitly from what the user picks (type "Costco" and Food
is pre-selected), or created explicitly (`is_explicit`) from the Rules screen —
"anything matching *Paycheck from Job* is income," "anything matching *Xcel* is
Utilities." Explicit rules can be applied retroactively to transactions already
imported.

`transaction_type` is what makes decision #19 workable: without a rule saying
otherwise, incoming money is an `adjustment`, not income. A rule of type
`adjustment` carries no category (enforced by check constraint); expense and
income rules require one.

### `recurring_rules`
Template transaction + cadence (monthly/weekly/biweekly) + next due date.
Rent, utilities, subscriptions, paychecks.

### `income_sources`
Named employers so income can be reported by source against the
annual goal, as the Budgeting sheet does.

---

## 5. Security model

- **Supabase Auth** handles password hashing, reset emails, and sessions.
  No hand-written authentication.
- **Row-level security on every table**, enforced by Postgres itself:
  `user_id = auth.uid()`. Even a bug in the frontend cannot return another
  user's rows — the database refuses.
- The Supabase *anon* key ships in the frontend by design; it is not a secret.
  RLS is what protects the data. The *service role* key must never appear in
  frontend code.
- No financial account numbers, routing numbers, or bank credentials are ever
  stored. Only user-typed names like "VISA".

---

## 6. Screens

As built. Home deliberately shows **two numbers only** — in accounts, and owed.
Net worth was removed entirely at the original author's request: a single blended figure hid
the thing he actually watches.

| Screen | Purpose |
|---|---|
| **Dashboard** | The two figures, unconfirmed count, month's spending, sparkline. Replaces the Budgeting sheet |
| **Account summary** | One row per account, tap through to that account's transactions |
| **Quick Add** | The phone screen. Amount → category → account → save, category pre-filled from merchant memory |
| **Ledger / EditTransaction** | Full history, filterable; tap any row to edit or delete |
| **Budget / GoalSheet** | Fixed then percent allocations, income by job, savings goals, confirm the month |
| **Accounts / EditAccount** | Add, rename, recolour, set balances and credit limits, hide |
| **Categories** | Same, for categories |
| **Rules** | Explicit merchant rules — match text → category and/or type |
| **Sync** | Setup token, account mapping, sync now, last-run status |
| **Settings** | Password, CSV export, sign out |

Hiding never deletes — history is kept.

---

## 7. Build order

1. ✅ Spec
2. ✅ Schema + RLS migration
3. ✅ App scaffold (Vite + React + TS, PWA, Supabase client)
4. ✅ Auth + template seeding
5. ✅ Ledger + quick add
6. ✅ Budgets + dashboard
7. ✅ Deploy
8. ✅ Bank sync + confirmation model
9. ✅ Accounts / categories / rules management
10. ⬜ Transfer rules inside the sync function
11. ⬜ Notifications (push + biweekly email)
12. ⬜ Spreadsheet import

Live ordering and status: `REQUESTS.md`.

---

## 8. Notes for future sessions

- the original author does not write code. Explain in outcomes, not implementation.
- Data export must always work — he should never feel locked in. CSV export of
  all transactions is a hard requirement before this is handed to family.
- The spreadsheet stays as the source of truth until the app has run in
  parallel for at least one full month.
