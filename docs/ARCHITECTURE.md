# Architecture

How the app is put together, and why it's put together that way.

---

## The shape of it

```
┌──────────────────────────┐
│  Browser (PWA)           │   React + TypeScript, built by Vite
│  static files on a CDN   │   installable, offline-capable shell
└───────────┬──────────────┘
            │  HTTPS, anon key, RLS enforced per request
┌───────────▼──────────────┐
│  Supabase                │
│  ├─ Postgres  (data)     │   every table row-level secured
│  ├─ Auth      (sessions) │   managed; no hand-written login
│  ├─ Edge Fn   (sync)     │   Deno; the only service-role code
│  └─ pg_cron   (schedule) │   twice-daily sync trigger
└───────────┬──────────────┘
            │  outbound only, read-only
┌───────────▼──────────────┐
│  SimpleFIN Bridge        │   bank aggregation (powered by MX)
└──────────────────────────┘
```

There is no backend server to run. The frontend is static files; everything
stateful is Postgres.

## Why these choices

**Supabase over a hand-rolled backend.** The deciding factor was authentication.
Login, sessions, and password reset are the riskiest code in a finance app and
the least interesting to write. Managed auth removes that whole surface. The
tradeoff — data lives on Supabase rather than your own machine — is accepted
deliberately, and the schema is plain Postgres you can `pg_dump` and take
elsewhere.

**Static hosting over a server.** No server means no server to patch, and free
tiers that don't sleep.

**A ~20-line hash router instead of a routing library.** Six fixed screens, and
the app never navigates to a user-supplied URL. A router library would add
dependency surface and a stream of open-redirect advisories for no benefit.
Routes are a closed set; anything unrecognized falls back to the dashboard, so a
hand-typed URL cannot navigate somewhere unexpected. See `src/lib/router.ts`.

**PGlite for schema tests.** Migrations are tested by running the real SQL inside
Postgres compiled to WebAssembly. No Docker, no local Postgres, no fixtures that
drift from production. The suites assert the actual constraints, including that
one user cannot read another's rows.

---

## Data model

All money is `bigint` **cents**. Every table carries `user_id` and is protected
by row-level security.

| Table | Holds |
|---|---|
| `profiles` | One row per user. Display name, currency, timezone, income goal |
| `accounts` | Name, kind, opening balance, credit limit, color, archived |
| `categories` | Name, kind (`expense`/`income`), color, sort order |
| `transactions` | The ledger. Account, category, type, signed amount, date, description |
| `budget_periods` | One row per user per month; draft or confirmed |
| `budget_allocations` | One row per category per month: fixed, % of pool, or % of surplus |
| `savings_goals` | Target, date, funding mode |
| `goal_contributions` | Planned and actual per month |
| `income_sources` | Named jobs |
| `income_forecasts` | Per-month prediction per source |
| `merchant_rules` | Match text → category and/or type, optionally scoped to one account |
| `transfer_rules` | "Payments to this card come from that checking account" |
| `recurring_rules` | Template transaction + cadence |
| `reconciliations` | Statement balance vs. computed, and the adjustment written |
| `sync_credentials` | Access tokens. **RLS on, zero policies** — unreadable by any client |
| `sync_accounts` | Provider accounts and their mapping to yours |
| `sync_runs` | History of every sync, for diagnosis |

### Views, all `security_invoker = on`

`account_balances`, `budget_status`, `budget_plan`, `allocation_resolved`,
`goal_progress`, `goal_contribution_resolved`.

> **`security_invoker = on` is not optional.** Without it a view runs as its
> owner and bypasses row-level security — every user would see every user's
> data. Any new view must set it.

---

## The invariants

Enforced by database constraints, not UI validation. The UI can have bugs; these
still hold.

**Money is integer cents.** Floating point cannot represent `0.10`, and the
error compounds across a ledger.

**One sign convention.** `amount_cents` is positive into an account, negative
out — uniform across assets and liabilities. A credit-card purchase is negative,
so the card's balance goes negative and the amount owed is its negation. Check
constraints reject an expense that isn't negative or income that isn't positive.

**Totals are derived, never stored.** Spent, allocated, remaining, and goal
progress are computed at read time. A stored total is a number that can disagree
with the ledger.

**Balances are bank-authoritative where a bank reports one.** The one deliberate
exception, and it's scoped: the derived ledger figure is still computed, and
both are exposed alongside a `drift_cents` difference. If a user enters a
balance more recently than the bank last reported, theirs wins until the bank
reports again — freshest source wins, in either direction.

**Nothing counts until confirmed.** Imported and app-created rows carry
`confirmed_at = null` and are excluded from every balance and budget view.
Typing a transaction confirms it immediately. A permanent `source` column
records whether a row came from you, a bank, or the app.

**Income is a transaction type, not a category** — and incoming money is only
income when a rule says so. Everything else imports as an `adjustment`: it moves
the balance without claiming to be earnings. Card payments, refunds, and
transfers between your own accounts would otherwise inflate income and, through
percentage budgeting, inflate every allocation derived from it.

**Transfers are not spending.** Two rows sharing a `transfer_group_id`, no
category, never counted against a budget.

**RLS on every table**, `user_id = auth.uid()`.

---

## The budget engine

Four stages, resolved at read time in `allocation_resolved`:

```
effective income        predicted, actual, or greater-of (your choice)
  − fixed allocations   rent, insurance — off the top
  − goal contributions  fixed-mode savings goals
  = pool                floors at zero; you cannot allocate what you don't have
  − % of pool           "20% of what's left to food"
  = surplus
  − % of surplus        "if there's extra, 5% toward this"
```

A month starts as a **draft**, pre-filled from the last *confirmed* month.
Confirming locks it as the plan of record. Unspent money does not roll over.

Savings goals are budget lines. A goal with a cost and a date has a contribution
floor of `cost ÷ months remaining` — the slider will not go below what actually
reaches the target, because a goal you can silently under-fund is a goal that
quietly misses its date.

---

## Bank sync

`supabase/functions/simplefin-sync/` is the only code that runs with the service
role.

1. Reads the access token from `sync_credentials` (unreadable by any client).
2. Pulls accounts and transactions for a **fixed 30-day window from midnight**.
3. Upserts `sync_accounts` with reported balances.
4. Inserts transactions with `source='imported'`, `confirmed_at=null`, and an
   `external_id`. A unique index on `(sync_account_id, external_id)` makes
   re-runs idempotent.
5. Applies merchant rules — account-scoped rules beat general ones, longer match
   text beats shorter.
6. Writes a `sync_runs` row.

> **The lookback window must be a fixed span from midnight, not a delta from the
> last sync.** Using `last_synced_at − 3 days` as a timestamp silently and
> permanently loses transactions: an 8pm sync misses anything posted earlier on
> the third day back, and the dedupe index means it's never retried. Re-import
> is free, so a generous window costs nothing and a narrow one loses money.

A read-only `diagnose` action reports exactly what the provider returned, which
distinguishes "the bank sent nothing" from "we dropped it."

---

## Security model

- **Managed auth.** No hand-written password hashing, sessions, or reset flows.
- **RLS everywhere**, enforced by Postgres. A frontend bug cannot return another
  user's rows; the database refuses.
- **The anon key is public by design** and ships in the bundle. RLS is the
  protection. The `service_role` key must never appear in frontend code or the
  repository.
- **Sync tokens are write-only from the client** — saved through a
  `security definer` function, read only by the Edge Function.
- **No account or routing numbers are ever stored.** Only names you type.
- **The app cannot move money.** SimpleFIN is read-only, and ACH origination
  requires being a licensed money transmitter. The app computes what to
  transfer; you make the transfer.

---

## Testing

```bash
npm test              # unit + schema/RLS
npm run test:unit     # fast
npm run test:schema   # migrations in real Postgres (WASM)
```

Schema suites live in `supabase/tests/` and each build a database from the
migrations, then assert behavior — including cross-user isolation, sign
constraints, confirmation filtering, balance authority, and rule precedence.

Only numbered `NNNN_name.sql` files belong in `supabase/migrations/`; the
harness runs everything in that directory.
