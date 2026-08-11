-- ============================================================================
-- save_sync_credentials_admin — the service-role counterpart to
-- save_sync_credentials.
--
-- The Edge Function performs the SimpleFIN token claim, so it must store the
-- resulting access URL. It runs as the service role, where auth.uid() is null,
-- so the user-facing function can't be reused — it needs the user id passed in.
--
-- Access is revoked from every client role. Only the service role (which
-- bypasses RLS by design) can call it, so passing an arbitrary user_id is not
-- an escalation path for anyone who could not already read the whole database.
-- ============================================================================

create or replace function public.save_sync_credentials_admin(
  p_user_id uuid,
  p_access_url text
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_connection_id uuid;
begin
  if p_user_id is null then
    raise exception 'user id required';
  end if;
  if p_access_url is null or length(trim(p_access_url)) = 0 then
    raise exception 'access url required';
  end if;
  if not exists (select 1 from auth.users where id = p_user_id) then
    raise exception 'unknown user';
  end if;

  select id into v_connection_id
  from public.sync_connections
  where user_id = p_user_id and provider = 'simplefin'
  limit 1;

  if v_connection_id is null then
    insert into public.sync_connections (user_id, provider)
    values (p_user_id, 'simplefin')
    returning id into v_connection_id;
  else
    update public.sync_connections
       set status = 'active', last_error = null, updated_at = now()
     where id = v_connection_id;
  end if;

  insert into public.sync_credentials (connection_id, user_id, access_url)
  values (v_connection_id, p_user_id, trim(p_access_url))
  on conflict (connection_id) do update set access_url = excluded.access_url;

  return v_connection_id;
end $$;

-- Clients must never call this: it takes a user id as an argument.
revoke all on function public.save_sync_credentials_admin(uuid, text) from public;
revoke all on function public.save_sync_credentials_admin(uuid, text) from anon;
revoke all on function public.save_sync_credentials_admin(uuid, text) from authenticated;
