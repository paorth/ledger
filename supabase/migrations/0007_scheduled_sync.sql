-- ============================================================================
-- Scheduled bank sync — 6am and 12pm, every day, in each user's local time.
--
-- The cron job runs HOURLY and asks "whose local clock just struck 6 or 12?"
-- rather than firing at two fixed UTC times. Two reasons:
--
--   * Daylight saving. A job pinned to 12:00 UTC is 6am in Denver in summer
--     and 5am in winter. Users notice that; the schedule should not drift.
--   * Family in other timezones. A relative abroad gets 6am *their* time from
--     the same job, with no extra configuration.
--
-- Each user's timezone already lives on `profiles.timezone`.
-- ============================================================================

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- ─────────────────────────────────────────────────────────────────────────
-- Scheduler config. One row. Holds the function URL and the shared secret
-- the Edge Function checks before honouring a user_id from the request body.
--
-- RLS on, no policies — same deny-all pattern as sync_credentials. pg_cron
-- runs as the database owner and bypasses RLS, so the job can read it while
-- no client ever can.
-- ─────────────────────────────────────────────────────────────────────────
create table public.cron_config (
  id           boolean primary key default true check (id),
  function_url text not null,
  cron_secret  text not null,
  -- Local hours to sync at. Change these to change the schedule.
  sync_hours   integer[] not null default array[6, 12],
  enabled      boolean not null default true,
  updated_at   timestamptz not null default now()
);

alter table public.cron_config enable row level security;
-- Intentionally no policies.

-- ⚠️ SET THESE BEFORE RUNNING.
--   function_url — your project's Edge Function URL. Find your project ref in
--                  the Supabase dashboard URL, or under Project Settings.
--   cron_secret  — a long random string. Generate one with:
--                      openssl rand -hex 32
--                  and set the SAME value as an Edge Function secret:
--                      npx supabase secrets set CRON_SECRET=<value>
--                  The function refuses any request whose secret doesn't match,
--                  so an unset or mismatched value means syncs silently do not
--                  run.
insert into public.cron_config (function_url, cron_secret)
values (
  'https://YOUR_PROJECT_REF.supabase.co/functions/v1/simplefin-sync',
  'REPLACE_WITH_YOUR_CRON_SECRET'
)
-- do nothing, deliberately: re-running this file must never clobber a working
-- configuration with the placeholders above. To change it later, update the row:
--
--   update public.cron_config
--      set function_url = '...', cron_secret = '...', updated_at = now();
on conflict (id) do nothing;

-- ─────────────────────────────────────────────────────────────────────────
-- run_due_syncs — fires for every connection whose owner's local hour matches.
--
-- The "haven't synced in 3 hours" guard makes the job idempotent: a retry, a
-- clock change, or an overlapping run can't trigger two syncs in the same
-- window. (Duplicate imports would be caught downstream by the external_id
-- unique index anyway — this just avoids the wasted work.)
-- ─────────────────────────────────────────────────────────────────────────
create or replace function public.run_due_syncs()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_cfg     public.cron_config%rowtype;
  v_conn    record;
  v_fired   integer := 0;
begin
  select * into v_cfg from public.cron_config where id;
  if not found or not v_cfg.enabled then
    return 0;
  end if;

  for v_conn in
    select c.id as connection_id, c.user_id
    from public.sync_connections c
    join public.profiles p on p.id = c.user_id
    where c.status <> 'disabled'
      -- Whose local hour is one of the configured sync hours right now?
      and extract(hour from (now() at time zone coalesce(p.timezone, 'UTC')))::int
          = any (v_cfg.sync_hours)
      -- ...and who hasn't already been synced in this window.
      and (c.last_synced_at is null or c.last_synced_at < now() - interval '3 hours')
  loop
    perform net.http_post(
      url     := v_cfg.function_url,
      headers := jsonb_build_object(
                   'Content-Type',  'application/json',
                   'x-cron-secret', v_cfg.cron_secret
                 ),
      body    := jsonb_build_object('action', 'sync', 'user_id', v_conn.user_id),
      timeout_milliseconds := 60000
    );
    v_fired := v_fired + 1;
  end loop;

  return v_fired;
end $$;

revoke all on function public.run_due_syncs() from public;
revoke all on function public.run_due_syncs() from anon;
revoke all on function public.run_due_syncs() from authenticated;

-- ─────────────────────────────────────────────────────────────────────────
-- Hourly job. Runs at :05 rather than :00 to sit clear of the top-of-hour
-- crowd on shared infrastructure.
-- ─────────────────────────────────────────────────────────────────────────
select cron.unschedule('finance-sync-hourly')
where exists (select 1 from cron.job where jobname = 'finance-sync-hourly');

select cron.schedule(
  'finance-sync-hourly',
  '5 * * * *',
  $$select public.run_due_syncs()$$
);
