# Ledger

[![CI](https://github.com/paorth/ledger/actions/workflows/ci.yml/badge.svg)](https://github.com/paorth/ledger/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

A self-hosted personal finance tracker. Connects to your banks, imports
transactions automatically, and holds you to a budget you actually set — on your
own infrastructure, on free tiers, with your data in a database you control.

Installable to a phone home screen as a PWA. Multi-user by design: hand the same
URL to family and each person gets a fully isolated set of books.

**Nothing counts until you confirm it.** Imported transactions sit outside every
balance and budget until you approve them, so the numbers you see are always
numbers you've agreed to.

---

## Why this exists

It replaces a spreadsheet. If you already track money in a sheet, you know the
failure modes: it's unusable on a phone, so entry lags; balances drift because
they're hand-maintained; and one miscategorized row is invisible forever.

The design follows from those:

- **Money is integer cents.** Never floats. `0.1 + 0.2 !== 0.3`, and rounding
  drift in a ledger is unacceptable.
- **Totals are computed, never stored.** Spent, allocated, remaining, and goal
  progress are derived at read time. A stored total is a number that can
  disagree with the ledger.
- **Where a bank reports a balance, the bank wins.** The one deliberate
  exception. The derived figure is still computed and the gap shown as drift, so
  a disagreement is visible rather than silent.
- **One sign convention.** Amounts are positive into an account, negative out —
  uniform across checking and credit cards, so liabilities subtract themselves.
  The database rejects an expense that isn't negative.
- **Transfers aren't spending.** Paying a credit card moves money between two of
  your own accounts. It touches no category and no budget.
- **Income is a transaction type, not a category** — and money arriving only
  counts as income if a rule says so. Otherwise it's an adjustment, so refunds
  and repayments don't inflate what the budget thinks you earned.

These are enforced by database constraints, not UI validation. See
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

---

## Features

**Accounts** — checking, savings, cash, credit cards, investments, loans. Add
them manually or link a bank. Hide without deleting; history is kept.

**Bank sync** — via [SimpleFIN Bridge](https://beta-bridge.simplefin.org/)
(~$1.50/month, read-only, and *cannot* move money). Runs twice daily on a
schedule. Every import lands unconfirmed and waits for you.

**Budgeting in four stages** — fixed amounts come off the top (rent, insurance),
then a percentage of what's left, then a percentage of the surplus after that
("if there's extra, 5% toward this"). Confirm a month to lock it as the plan of
record; the next month pre-fills from it. No rollover.

**Savings goals** — set a cost and a date and the contribution slider won't go
below what actually reaches it. $2,000 in 3 months means the floor is $666.67.

**Rules** — "anything containing *Paycheck* is income," optionally scoped to one
account, because the same wording can mean different things in different banks.
Rules apply to what's already waiting, not just future imports.

**Income by source** — track multiple jobs separately with editable per-month
predictions, and budget against predicted, actual, or whichever is greater.

---

## Quick start

You need [Node.js 22.6+](https://nodejs.org) (24 recommended) and a free
[Supabase](https://supabase.com) account.

```bash
git clone https://github.com/paorth/ledger.git
cd ledger
npm install
cp .env.example .env      # fill in from your Supabase project
npm run dev
```

Then load `supabase/schema.sql` into your Supabase SQL editor to create the
database. Full walkthrough, including deployment and bank linking:
**[docs/SELF_HOSTING.md](docs/SELF_HOSTING.md)**.

---

## Documentation

| | |
|---|---|
| [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md) | Set up your own instance, start to finish |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | How it's built and why |
| [docs/DESIGN.md](docs/DESIGN.md) | Design decisions and the reasoning behind them |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Development setup, testing, conventions |
| [SECURITY.md](SECURITY.md) | Security model and how to report a vulnerability |

---

## Commands

| Command | What it does |
|---|---|
| `npm run dev` | Local dev server |
| `npm run build` | Production build into `dist/` |
| `npm run typecheck` | TypeScript, app and tests |
| `npm test` | Unit tests + full schema/RLS verification |
| `npm run test:unit` | Unit tests only (fast) |
| `npm run test:schema` | Runs every migration in an in-memory Postgres and asserts the invariants, including that one user cannot read another's rows |

Schema tests run against [PGlite](https://pglite.dev) — real Postgres compiled
to WebAssembly — so they need no Docker and no local database.

---

## Cost

| | |
|---|---|
| Hosting (Netlify or Cloudflare Pages) | Free tier |
| Database + auth (Supabase) | Free tier |
| Bank sync (SimpleFIN, optional) | ~$1.50/month |
| Domain (optional) | ~$12/year, or free on `*.netlify.app` |

Manual entry costs nothing at all.

---

## A word on your money

This software is provided as-is under the MIT license. It is a personal
bookkeeping tool, not an accounting system of record — keep your bank
statements. Run it alongside your existing method for a full month before
trusting it.

**It cannot move money.** SimpleFIN is read-only by design, and moving money
would require being a licensed money transmitter. The app computes what to
transfer; you make the transfer.

## License

[MIT](LICENSE)
