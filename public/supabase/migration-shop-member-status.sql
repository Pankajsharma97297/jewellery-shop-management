-- Ensure every existing shop membership has a constrained active/inactive status.
alter table public.shop_members
  add column if not exists status text default 'active';

update public.shop_members
set status = 'active'
where status is null;

alter table public.shop_members
  alter column status type text using status::text,
  alter column status set default 'active',
  alter column status set not null;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.shop_members'::regclass
      and conname = 'shop_members_status_check'
  ) then
    alter table public.shop_members
      add constraint shop_members_status_check
      check (status in ('active', 'inactive'));
  end if;
end;
$$;
