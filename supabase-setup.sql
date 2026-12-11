-- Run once in the SQL Editor of a new Supabase project.
begin;

create table public.workspaces (
  user_id uuid primary key references auth.users (id) on delete cascade,
  tasks jsonb not null default '[]'::jsonb,
  profile jsonb not null default '{"name":"TaskOps User"}'::jsonb,
  updated_at timestamptz not null default clock_timestamp()
);

alter table public.workspaces enable row level security;
revoke all on table public.workspaces from anon, authenticated;
grant select, insert, update on table public.workspaces to authenticated;

create policy "Read own workspace" on public.workspaces
  for select to authenticated using ((select auth.uid()) = user_id);

create policy "Insert own workspace" on public.workspaces
  for insert to authenticated with check ((select auth.uid()) = user_id);

create policy "Update own workspace" on public.workspaces
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

create function public.taskops_update_workspace_revision()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  -- The clients compare this value to detect a change since their last read.
  new.updated_at := greatest(clock_timestamp(), old.updated_at + interval '1 microsecond');
  return new;
end;
$$;

create trigger taskops_workspace_revision
  before update on public.workspaces
  for each row execute function public.taskops_update_workspace_revision();

commit;
