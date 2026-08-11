# Self-hosting

Setting up your own instance, start to finish. Roughly 30 minutes, and free
unless you want bank sync.

You do not need to know how to code. You will paste some SQL into a web page and
run a few terminal commands.

**Contents**
1. [Create the database](#1-create-the-database)
2. [Run it locally](#2-run-it-locally)
3. [Configure authentication](#3-configure-authentication)
4. [Put it online](#4-put-it-online)
5. [Install it on your phone](#5-install-it-on-your-phone)
6. [Connect your banks (optional)](#6-connect-your-banks-optional)
7. [Automatic daily sync (optional)](#7-automatic-daily-sync-optional)
8. [Adding family members](#8-adding-family-members)
9. [Troubleshooting](#troubleshooting)

---

## 1. Create the database

1. Sign up at [supabase.com](https://supabase.com) → **New project**. Any name;
   the free tier is fine. **Save the database password it shows you** — it is
   displayed once.
2. Wait for provisioning (a minute or two).
3. Open **SQL Editor** → **New query**.
4. Paste the entire contents of [`supabase/schema.sql`](../supabase/schema.sql)
   and press **Run**. It should report success.
5. Go to **Project Settings → API** and copy:
   - **Project URL** — `https://xxxxx.supabase.co`
   - **anon public** key — the long one labeled `anon` or starting
     `sb_publishable_`

> **On that key:** it is *designed* to be public and ships inside the app.
> Row-level security in the database is what protects your data. **Never** use
> the `service_role` key in frontend code or commit it anywhere — it bypasses
> those protections entirely.

`schema.sql` is every migration concatenated, for a fresh install. If you're
upgrading an existing instance instead, apply the files in
`supabase/migrations/` in numerical order from wherever you left off.

## 2. Run it locally

```bash
npm install
cp .env.example .env
```

Edit `.env` and paste in the two values from step 1:

```
VITE_SUPABASE_URL=https://xxxxx.supabase.co
VITE_SUPABASE_ANON_KEY=sb_publishable_...
```

Then:

```bash
npm run dev
```

Open the printed URL and create an account. You'll be seeded with starter
accounts and categories, which you can rename or hide — nothing is fixed.

## 3. Configure authentication

Two settings that will bite you later if skipped.

**Email confirmation.** By default Supabase requires new users to click a link
in an email before they can sign in, and the built-in email sender is throttled
to a few messages an hour. If that message doesn't arrive, you cannot log in.

- **Just you, testing?** Authentication → **Sign In / Providers** → Email → turn
  **off** "Confirm email".
- **Before anyone else joins,** set up real email (below) and turn it back on.

**Real email (Resend).** Password resets need working email, and people forget
passwords.

1. Sign up at [resend.com](https://resend.com) — free tier is 3,000/month.
2. Verify a sending domain (or use their test domain to start).
3. In Supabase: **Project Settings → Authentication → SMTP Settings** → enable
   custom SMTP and enter Resend's host, port, user, and API key.

**URL configuration.** Supabase defaults to `http://localhost:3000`, so
password-reset links sent to a deployed app point at a dead local server.

**Authentication → URL Configuration:**
- **Site URL** — your deployed URL, e.g. `https://your-app.netlify.app`
- **Redirect URLs** — add both:
  - `https://your-app.netlify.app/**`
  - `http://localhost:5173/**`

## 4. Put it online

The app is a static site plus a hosted database, so any static host works.

### Netlify

```bash
npm run build
npx netlify deploy --prod --dir=dist --no-build
```

> **Always pass `--no-build`.** Without it Netlify re-runs the build on their
> servers even though you just built locally. It's slower and burns free-tier
> build minutes for no benefit. Batch your changes into fewer deploys.

For continuous deploys instead, connect the repo at netlify.com → **Add new
site → Import an existing project**. Build settings come from `netlify.toml`.
Add `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` under **Site settings →
Environment variables** *before* the first deploy — they're baked in at build
time.

### Cloudflare Pages

A more generous free tier (unlimited bandwidth, 500 builds/month) and it works
with private repos.

- Build command: `npm run build`
- Output directory: `dist`
- Add the same two environment variables

### Anywhere else

`npm run build` produces a `dist/` folder of static files. Serve it from
anything. The only requirement is that your host serves `index.html` for unknown
paths — `netlify.toml` already does this; other hosts need a SPA fallback rule.

## 5. Install it on your phone

Open the site in Safari (iOS) or Chrome (Android) → Share → **Add to Home
Screen**. It launches full-screen with its own icon.

On iOS this is also required for push notifications to work at all.

## 6. Connect your banks (optional)

Bank sync uses [SimpleFIN Bridge](https://beta-bridge.simplefin.org/): about
$1.50/month, **read-only**, and it cannot move money. Each person uses their own
SimpleFIN account, so there's no shared app-wide credential.

1. Sign up at [beta-bridge.simplefin.org](https://beta-bridge.simplefin.org/).
2. Connect your institutions there.
3. Create a **Setup Token** — a long base64 string.
4. In the app: **Sync** → paste the token → **Save**.
5. Press **Sync now**. Your accounts appear; map each to one of yours.
6. Imported transactions land unconfirmed. Review and approve them.

Deploy the sync function:

```bash
npx supabase functions deploy simplefin-sync --project-ref YOUR_PROJECT_REF
```

**Not every bank works.** SimpleFIN is powered by MX, whose coverage changes
without notice. Payroll cards and small credit unions frequently aren't
reachable. Anything unsupported still works as a manual account — you just enter
those transactions yourself.

**A setup token is single-use** and exchanges for a permanent access token on
first sync. Getting an error on a second attempt with the same token is
expected; generate a new one.

### How credentials are stored

Your access token goes into a `sync_credentials` table with row-level security
enabled and **no policies at all** — meaning no client can read it, ever. Only
the Edge Function, running with the service role, can. Nothing in the UI ever
needs the token back, and a token that never reaches a browser cannot leak from
one.

## 7. Automatic daily sync (optional)

`supabase/migrations/0007_scheduled_sync.sql` sets up a `pg_cron` job that calls
the sync function on a schedule. It needs two things:

1. **Enable the extensions.** Database → Extensions → enable `pg_cron` and
   `pg_net`.
2. **Set a shared secret**, so only your scheduler can trigger a sync:

```bash
npx supabase secrets set CRON_SECRET="$(openssl rand -hex 32)" --project-ref YOUR_PROJECT_REF
```

Store the same value in the database where the cron job can read it — see the
comments in that migration file.

Check that it's actually firing:

```sql
select jobid, status, return_message, start_time
  from cron.job_run_details order by start_time desc limit 10;
```

## 8. Adding family members

They visit the same URL and create their own account. That's it.

Every table is protected by row-level security keyed on `user_id = auth.uid()`,
and every view runs with `security_invoker = on`. One person's data is invisible
to another — enforced by Postgres, not by application code. There is no admin
account and no way to see someone else's books.

Each person needs their own SimpleFIN subscription if they want bank sync.

**Set up real email first** (step 3). Relatives will forget passwords, and
without working email you cannot reset one.

---

## Troubleshooting

**"Invalid API key" or a blank screen.** The `.env` values weren't picked up.
They're read at *build* time — restart `npm run dev`, or on a host, set them and
redeploy.

**Can't log in; no confirmation email.** The built-in sender is rate-limited.
Turn off "Confirm email" in Supabase, or set up SMTP (step 3).

**Password-reset link goes somewhere dead.** URL configuration isn't set — see
step 3.

**Sync says it worked but nothing imported.** Usually the provider accounts
aren't mapped to yours. Open **Sync** and check each one. The Edge Function also
has a read-only `diagnose` action that reports exactly what SimpleFIN returned,
which is the fastest way to tell "the bank sent nothing" from "we dropped it."

**A balance looks wrong.** The bank's reported figure is the headline; the
drift number tells you how far the transaction ledger disagrees. Common causes:
an account's opening balance was never set, or transactions predating your
tracking. Set the opening balance on the account rather than inventing a
correcting transaction.

**A bank feed is frozen.** If the provider stops updating, you can enter a
balance yourself and it takes precedence — until the bank reports again, at
which point the bank takes over automatically. This is an escape hatch, not a
workflow: if you're using it regularly, the feed is broken and that's the thing
to fix.

**Tests fail on a fresh clone.** Run `npm install` first. Schema tests need
`@electric-sql/pglite`, which is a dev dependency.
