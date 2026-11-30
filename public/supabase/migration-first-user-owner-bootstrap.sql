-- Make the first registered shop account the owner without requiring an approval step.
create unique index if not exists shop_members_single_owner_idx
  on public.shop_members (role)
  where role = 'owner';

create or replace function public.bootstrap_first_shop_owner()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(741203, 1);

  if not exists (select 1 from public.shop_members) then
    insert into public.shop_members (user_id, role)
    values (new.id, 'owner')
    on conflict do nothing;
  end if;

  return new;
end;
$$;

revoke all on function public.bootstrap_first_shop_owner() from public, anon, authenticated;

drop trigger if exists bootstrap_first_shop_owner_after_auth_signup on auth.users;
create trigger bootstrap_first_shop_owner_after_auth_signup
  after insert on auth.users
  for each row execute function public.bootstrap_first_shop_owner();

do $$
declare
  first_user_id uuid;
begin
  perform pg_catalog.pg_advisory_xact_lock(741203, 1);

  if not exists (select 1 from public.shop_members where role = 'owner') then
    select auth_user.id
      into first_user_id
      from auth.users as auth_user
      order by auth_user.created_at, auth_user.id
      limit 1;

    if first_user_id is not null then
      insert into public.shop_members (user_id, role)
      values (first_user_id, 'owner')
      on conflict (user_id) do update set role = 'owner';
    end if;
  end if;
end;
$$;
