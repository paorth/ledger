# Contributing

Thanks for taking a look.

This started as one person's replacement for a spreadsheet, so it's opinionated
about how money is modelled. Those opinions are documented, and most of them
exist because the alternative broke something. [docs/DESIGN.md](docs/DESIGN.md)
records the decisions and the reasoning; please read the relevant part before
proposing a change to one.

## Getting set up

You need Node 22.6+ and a free Supabase project. The test suites are TypeScript
run directly by Node, which needs native type stripping — Node 20 cannot run
them.

```bash
npm install
cp .env.example .env      # fill in from your Supabase project
npm run dev
```

Full walkthrough in [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md).

## Before you open a PR

```bash
npm run typecheck
npm test
npm run build
```

All three must pass. There's no linter to appease and no formatter to run —
match the style of the file you're in.

## The invariants

These are enforced by database constraints, and they are the reason the books
can't silently drift. A change that weakens one needs a strong argument.

- **Money is integer cents.** Never floats, anywhere, for any reason.
- **One sign convention**: positive into an account, negative out. Uniform
  across assets and liabilities.
- **Totals are derived, never stored.**
- **Nothing counts until confirmed.** Anything the app creates or imports must
  land with `confirmed_at = null`.
- **Income is a transaction type, not a category**, and incoming money is not
  income unless a rule says so.
- **RLS on every table**; `security_invoker = on` on every view.

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) explains each of these.

## Migrations

- One numbered file per change: `NNNN_short_name.sql`, applied in order.
- **Only numbered files belong in `supabase/migrations/`** — the test harness
  runs everything in that directory.
- Never edit a migration that has shipped. Write a new one.
- Prefer guarded, re-runnable SQL: `add column if not exists`,
  `create index if not exists`, and `do $$ ... $$` blocks that check
  `pg_constraint` before adding a constraint. People apply these by hand and
  cannot always remember what they've already run.
- Add or extend a suite in `supabase/tests/` proving the new behavior.
- After adding a migration, regenerate the bootstrap file:
  `npm run build:schema`.

## Tests

```bash
npm run test:unit     # fast; pure functions
npm run test:schema   # migrations in real Postgres (WASM), ~30s
npm test              # both
```

Schema tests run against [PGlite](https://pglite.dev), so no Docker and no local
Postgres. Each suite builds a database from the migrations and asserts behavior
against it — the actual constraints, not mocks.

`pg_cron` and `pg_net` don't exist in PGlite; migrations needing them are in a
skip set in the harness.

**When a test fails, check whether the test is wrong before changing the code.**
More than one bug here has turned out to be a bad assertion.

## Style

- Comments explain **why**, not what. If a line is surprising, say what would go
  wrong without it.
- Prefer clarity over cleverness; this code handles someone's money.
- Match surrounding naming, comment density, and idiom.
- No new dependencies without a reason that outweighs the supply-chain and
  maintenance cost. The router is 20 hand-written lines for exactly this reason.

## Things likely to be accepted

- Bug fixes, with a test that fails without them
- Accessibility fixes
- Documentation, especially self-hosting friction you hit yourself
- Support for another bank aggregator behind the existing sync interface
- Performance work backed by a measurement

## Things to discuss first

Open an issue before building:

- Anything touching the invariants above
- New dependencies
- Schema changes beyond adding a column
- Large features — this app deliberately does less than a commercial product

## Reporting bugs

Include: what you expected, what happened, steps to reproduce, and whether it's
local or deployed. **Never paste real account numbers, tokens, keys, or
statements into an issue.** Redact amounts if they're not relevant.

Security issues go through [SECURITY.md](SECURITY.md), not the issue tracker.
