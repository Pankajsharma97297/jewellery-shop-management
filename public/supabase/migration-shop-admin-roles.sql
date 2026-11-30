-- Separate the initial shop owner from administrators and keep admin grants owner-only.
alter table public.shop_members
  add column if not exists role text not null default 'admin'
  check (role in ('owner', 'admin'));

create or replace function public.grant_shop_admin(p_email text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_user_id uuid;
  target_email text;
  assigned_role text;
  already_member boolean;
begin
  if auth.uid() is null or not exists (
    select 1 from public.shop_members
    where user_id = auth.uid() and role = 'owner'
  ) then
    raise exception 'Only the shop owner can grant administrator access';
  end if;

  if p_email is null or trim(p_email) = '' then
    raise exception 'Enter the email of an existing Supabase Auth user';
  end if;

  select u.id, u.email
    into target_user_id, target_email
    from auth.users as u
    where lower(u.email) = lower(trim(p_email))
    limit 1;

  if target_user_id is null then
    raise exception 'No Supabase Auth user found for that email';
  end if;

  select exists (
    select 1 from public.shop_members where user_id = target_user_id
  ) into already_member;

  insert into public.shop_members (user_id, role)
  values (target_user_id, 'admin')
  on conflict (user_id) do nothing;

  select m.role
    into assigned_role
    from public.shop_members as m
    where m.user_id = target_user_id;

  return jsonb_build_object(
    'user_id', target_user_id,
    'email', target_email,
    'role', assigned_role,
    'already_member', already_member
  );
end;
$$;

create or replace function public.list_shop_members()
returns table (user_id uuid, email text, role text)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null or not exists (
    select 1 from public.shop_members as current_member
    where current_member.user_id = auth.uid() and current_member.role = 'owner'
  ) then
    raise exception 'Only the shop owner can view administrator accounts';
  end if;

  return query
    select member.user_id, auth_user.email::text, member.role
    from public.shop_members as member
    join auth.users as auth_user on auth_user.id = member.user_id
    order by (member.role = 'owner') desc, auth_user.email;
end;
$$;

revoke all on function public.grant_shop_admin(text) from public, anon;
revoke all on function public.list_shop_members() from public, anon;
grant execute on function public.grant_shop_admin(text) to authenticated;
grant execute on function public.list_shop_members() to authenticated;
