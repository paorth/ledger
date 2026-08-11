# Security

## Reporting a vulnerability

**Do not open a public issue for a security problem.**

Use GitHub's [private vulnerability
reporting](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing/privately-reporting-a-security-vulnerability)
(the **Security** tab → **Report a vulnerability**). Include what you found, how
to reproduce it, and what an attacker could do with it.

This is a personal project maintained in spare time. Expect a first response
within about a week. Please give a reasonable window to fix before disclosing.

## The security model

This is a self-hosted app: **you run your own instance and own your own data.**
There is no shared service and no central operator with access to your books.

**Row-level security is the protection.** Every table is guarded by
`user_id = auth.uid()`, enforced by Postgres. Every view sets
`security_invoker = on`. A bug in the frontend cannot return another user's
rows, because the database refuses to.

**The anon key is public by design.** It ships inside the JavaScript bundle —
that is how Supabase is meant to work, and it is not a secret. RLS is what
stands between a request and the data.

**The `service_role` key must never appear in frontend code or this
repository.** It bypasses row-level security entirely. The only place it belongs
is a Supabase Edge Function secret.

**Bank tokens are write-only from the client.** `sync_credentials` has RLS
enabled with *no policies at all* — no client can read it under any
circumstances. Tokens are saved through a `security definer` function and read
only by the sync Edge Function running as the service role. Nothing in the UI
needs the token back, and a token that never reaches a browser cannot leak from
one.

**No bank credentials touch this app.** Authentication happens on SimpleFIN's
side. This app holds an access token that grants *read-only* transaction access,
nothing more.

**The app cannot move money.** SimpleFIN is read-only, and originating
transfers would require being a licensed money transmitter. Even a total
compromise of an instance cannot move funds.

**No account or routing numbers are stored.** Only names you type.

## If you self-host

Things that are your responsibility:

- **Never commit `.env`.** It's gitignored; keep it that way.
- **Set a real `CRON_SECRET`** if you enable scheduled sync — the placeholder in
  `0007_scheduled_sync.sql` is not a secret.
- **Use real SMTP before others join.** Password reset depends on email.
- **Set the Supabase URL configuration**, or reset links point somewhere dead.
- **Keep dependencies current.** `npm audit` regularly.
- **Enable MFA on your Supabase and hosting accounts.** They are the actual
  perimeter around your data.

## Scope

In scope: authentication bypass, cross-user data access, RLS gaps, SQL
injection, XSS, credential exposure, anything letting one user see or change
another's data.

Out of scope: issues requiring a compromised device or Supabase account,
missing rate limits on self-hosted instances, social engineering, and the anon
key being public (that is by design).
