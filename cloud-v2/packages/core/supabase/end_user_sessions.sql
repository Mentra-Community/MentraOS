-- Ends every Supabase session of one person, for Core's account-wide sign-out
-- (`signOutAllSessions` in `src/services/account/gotrue.client.ts`).
--
-- Supabase's own global sign-out needs an access token of that person. This
-- needs only the user ID, so it also covers accounts without an email address.
-- Deleting a session deletes its refresh tokens (foreign key, ON DELETE CASCADE).
--
-- A banned account is refused and keeps its session records: Supabase already
-- refuses to refresh them while the ban lasts.
--
-- Only the project's secret key (`service_role`) may call it:
--   POST /rest/v1/rpc/end_user_sessions  {"target_user": "<user ID>"}
--
-- Run it in the project's SQL editor before deploying a Core that calls it. It
-- can be run again. To remove it, once no Core calls it any more:
--   drop function public.end_user_sessions(uuid);

begin;

create or replace function public.end_user_sessions(target_user uuid)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  ended integer;
begin
  if exists (select 1 from auth.users where id = target_user and banned_until > now()) then
    raise exception 'account is banned; its sessions are kept';
  end if;
  delete from auth.sessions where user_id = target_user;
  get diagnostics ended = row_count;
  return ended;
end;
$$;

revoke all on function public.end_user_sessions(uuid) from public, anon, authenticated;
grant execute on function public.end_user_sessions(uuid) to service_role;

commit;

notify pgrst, 'reload schema';
