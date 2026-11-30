-- Add profile, status and section permissions to shop memberships.
alter table public.shop_members
  add column if not exists email text,
  add column if not exists full_name text not null default '',
  add column if not exists mobile_number text,
  add column if not exists status text not null default 'active'
    check (status in ('active', 'inactive')),
  add column if not exists permissions text[] not null default array[]::text[],
  add column if not exists updated_at timestamptz not null default now();

update public.shop_members as member
set email = auth_user.email,
    full_name = coalesce(nullif(member.full_name, ''), auth_user.raw_user_meta_data->>'full_name', ''),
    mobile_number = coalesce(member.mobile_number, auth_user.raw_user_meta_data->>'phone')
from auth.users as auth_user
where auth_user.id = member.user_id;

-- Existing members keep the application access they had before this migration.
update public.shop_members
set permissions = array[
  'dashboard', 'billing', 'products', 'customers', 'suppliers',
  'purchases', 'sales', 'reports', 'settings'
]::text[]
where role = 'admin';

alter table public.shop_members
  drop constraint if exists shop_members_permissions_check;
alter table public.shop_members
  add constraint shop_members_permissions_check
  check (permissions <@ array[
    'dashboard', 'billing', 'products', 'customers', 'suppliers',
    'purchases', 'sales', 'reports', 'settings', 'admin-management'
  ]::text[]);

create or replace function public.sync_shop_member_email()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.email is distinct from old.email then
    update public.shop_members
    set email = new.email, updated_at = now()
    where user_id = new.id;
  end if;
  return new;
end;
$$;

drop trigger if exists sync_shop_member_email_after_auth_update on auth.users;
create trigger sync_shop_member_email_after_auth_update
  after update of email on auth.users
  for each row execute function public.sync_shop_member_email();

create or replace function public.has_shop_permission(p_permission text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.shop_members as member
    where member.user_id = auth.uid()
      and member.status = 'active'
      and (
        member.role = 'owner'
        or p_permission = any(member.permissions)
      )
  );
$$;

revoke all on function public.sync_shop_member_email() from public, anon, authenticated;
revoke all on function public.has_shop_permission(text) from public, anon;
grant execute on function public.has_shop_permission(text) to authenticated;

-- Dashboard and billing may read the relevant catalogue records, but do not
-- grant direct writes that could bypass the atomic sale and purchase RPCs.
drop policy if exists "shop members manage customers" on public.customers;
drop policy if exists "shop members read customers" on public.customers;
drop policy if exists "customer managers manage customers" on public.customers;
create policy "shop members read customers" on public.customers
  for select to authenticated
  using (
    public.has_shop_permission('customers')
    or public.has_shop_permission('billing')
    or public.has_shop_permission('reports')
    or public.has_shop_permission('dashboard')
  );
create policy "customer managers manage customers" on public.customers
  for all to authenticated
  using (public.has_shop_permission('customers'))
  with check (public.has_shop_permission('customers'));

drop policy if exists "shop members manage products" on public.products;
drop policy if exists "shop members read products" on public.products;
drop policy if exists "product managers manage products" on public.products;
create policy "shop members read products" on public.products
  for select to authenticated
  using (
    public.has_shop_permission('products')
    or public.has_shop_permission('billing')
    or public.has_shop_permission('purchases')
    or public.has_shop_permission('reports')
    or public.has_shop_permission('dashboard')
  );
create policy "product managers manage products" on public.products
  for all to authenticated
  using (public.has_shop_permission('products'))
  with check (public.has_shop_permission('products'));

drop policy if exists "shop members manage suppliers" on public.suppliers;
drop policy if exists "shop members read suppliers" on public.suppliers;
drop policy if exists "supplier managers manage suppliers" on public.suppliers;
create policy "shop members read suppliers" on public.suppliers
  for select to authenticated
  using (
    public.has_shop_permission('suppliers')
    or public.has_shop_permission('purchases')
    or public.has_shop_permission('reports')
  );
create policy "supplier managers manage suppliers" on public.suppliers
  for all to authenticated
  using (public.has_shop_permission('suppliers'))
  with check (public.has_shop_permission('suppliers'));

drop policy if exists "shop members manage purchases" on public.purchases;
drop policy if exists "purchase readers" on public.purchases;
create policy "purchase readers" on public.purchases
  for select to authenticated
  using (
    public.has_shop_permission('purchases')
    or public.has_shop_permission('reports')
    or public.has_shop_permission('dashboard')
  );

drop policy if exists "shop members manage sales" on public.sales;
drop policy if exists "sales readers" on public.sales;
create policy "sales readers" on public.sales
  for select to authenticated
  using (
    public.has_shop_permission('sales')
    or public.has_shop_permission('reports')
    or public.has_shop_permission('dashboard')
  );

drop policy if exists "shop members manage invoice_items" on public.invoice_items;
drop policy if exists "invoice item readers" on public.invoice_items;
create policy "invoice item readers" on public.invoice_items
  for select to authenticated
  using (
    public.has_shop_permission('sales')
    or public.has_shop_permission('reports')
  );

drop policy if exists "shop members manage payments" on public.payments;
drop policy if exists "payment readers" on public.payments;
create policy "payment readers" on public.payments
  for select to authenticated
  using (
    public.has_shop_permission('sales')
    or public.has_shop_permission('reports')
  );

revoke insert, update, delete on public.sales, public.purchases, public.payments, public.invoice_items from authenticated;

create or replace function public.record_sale(p_sale jsonb)
returns public.sales
language plpgsql
security definer
set search_path = ''
as $$
declare
  result public.sales;
  line jsonb;
  locked_product public.products;
  quantity integer;
  received numeric;
begin
  if not public.has_shop_permission('billing') then
    raise exception 'Billing permission is required';
  end if;
  if p_sale is null or coalesce(p_sale->>'invoice_no', '') = '' then
    raise exception 'Invoice number is required';
  end if;
  if jsonb_typeof(coalesce(p_sale->'items', '[]'::jsonb)) <> 'array' then
    raise exception 'Invoice items must be an array';
  end if;
  if jsonb_array_length(coalesce(p_sale->'items', '[]'::jsonb)) = 0 then
    raise exception 'At least one invoice item is required';
  end if;
  if exists (
    select 1 from public.sales where invoice_no = p_sale->>'invoice_no'
  ) then
    raise exception 'Invoice number already exists';
  end if;

  received := round(
    least(
      greatest(coalesce((p_sale->>'received_amount')::numeric, 0), 0),
      greatest(coalesce((p_sale->>'total')::numeric, 0), 0)
    ),
    2
  );

  insert into public.sales(
    invoice_no, customer_id, customer_name, customer_phone, subtotal,
    discount, tax, total, payment_mode, received_amount, items
  )
  values (
    p_sale->>'invoice_no',
    nullif(p_sale->>'customer_id', '')::uuid,
    coalesce(p_sale->>'customer_name', 'Walk-in Customer'),
    p_sale->>'customer_phone',
    coalesce((p_sale->>'subtotal')::numeric, 0),
    coalesce((p_sale->>'discount')::numeric, 0),
    coalesce((p_sale->>'tax')::numeric, 0),
    coalesce((p_sale->>'total')::numeric, 0),
    coalesce(p_sale->>'payment_mode', 'Cash'),
    received,
    coalesce(p_sale->'items', '[]'::jsonb)
  )
  returning * into result;

  for line in
    select value from jsonb_array_elements(p_sale->'items')
  loop
    quantity := coalesce((line->>'qty')::integer, 1);
    if quantity < 1 then
      raise exception 'Quantity must be positive';
    end if;

    select * into locked_product
    from public.products
    where id = (line->>'product_id')::uuid
    for update;

    if not found or locked_product.stock_qty < quantity then
      raise exception 'Insufficient stock for %', coalesce(line->>'name', 'invoice item');
    end if;

    update public.products
    set stock_qty = stock_qty - quantity, updated_at = now()
    where id = locked_product.id;

    insert into public.invoice_items(
      sale_id, product_id, product_name, category, purity, gross_weight,
      net_weight, rate, quantity, making_charge, wastage, line_total
    )
    values (
      result.id, locked_product.id,
      coalesce(line->>'name', locked_product.name),
      coalesce(line->>'category', locked_product.category),
      coalesce(line->>'purity', locked_product.purity),
      coalesce((line->>'gross_weight')::numeric, locked_product.gross_weight),
      coalesce((line->>'net_weight')::numeric, locked_product.net_weight),
      coalesce((line->>'rate')::numeric, 0),
      quantity,
      coalesce((line->>'making')::numeric, 0),
      coalesce((line->>'wastage')::numeric, 0),
      (
        coalesce((line->>'rate')::numeric, 0) * coalesce((line->>'net_weight')::numeric, 0)
        + coalesce((line->>'making')::numeric, 0)
        + coalesce((line->>'wastage')::numeric, 0)
      ) * quantity
    );
  end loop;

  if received > 0 then
    insert into public.payments(sale_id, amount, payment_mode)
    values (result.id, received, coalesce(p_sale->>'payment_mode', 'Cash'));
  end if;

  if result.customer_id is not null then
    update public.customers
    set outstanding = greatest(0, outstanding + (result.total - received))
    where id = result.customer_id;
  end if;

  return result;
end;
$$;

create or replace function public.record_purchase(p_purchase jsonb)
returns public.purchases
language plpgsql
security definer
set search_path = ''
as $$
declare
  result public.purchases;
  line jsonb;
  new_product_id uuid;
begin
  if not public.has_shop_permission('purchases') then
    raise exception 'Purchases permission is required';
  end if;
  if p_purchase is null or jsonb_typeof(coalesce(p_purchase->'items', '[]'::jsonb)) <> 'array' then
    raise exception 'Purchase items must be an array';
  end if;
  if jsonb_array_length(coalesce(p_purchase->'items', '[]'::jsonb)) = 0 then
    raise exception 'At least one purchase item is required';
  end if;

  insert into public.purchases(supplier_name, total, items)
  values (
    coalesce(p_purchase->>'supplier_name', ''),
    coalesce((p_purchase->>'total')::numeric, 0),
    coalesce(p_purchase->'items', '[]'::jsonb)
  )
  returning * into result;

  for line in
    select value from jsonb_array_elements(coalesce(p_purchase->'items', '[]'::jsonb))
  loop
    if line ? 'product_id' then
      update public.products
      set stock_qty = stock_qty + coalesce((line->>'qty')::integer, 1), updated_at = now()
      where id = (line->>'product_id')::uuid;
    else
      insert into public.products(
        name, category, purity, gross_weight, net_weight, stock_qty, purchase_price, sale_price
      )
      values (
        coalesce(line->>'name', 'Jewellery'),
        coalesce(line->>'category', 'Gold'),
        coalesce(line->>'purity', ''),
        coalesce((line->>'gross_weight')::numeric, 0),
        coalesce((line->>'net_weight')::numeric, 0),
        coalesce((line->>'qty')::integer, 1),
        coalesce((line->>'purchase_price')::numeric, 0),
        coalesce((line->>'sale_price')::numeric, 0)
      )
      returning id into new_product_id;
    end if;
  end loop;

  return result;
end;
$$;

create or replace function public.create_billing_customer(p_customer jsonb)
returns public.customers
language plpgsql
security definer
set search_path = ''
as $$
declare
  result public.customers;
begin
  if not public.has_shop_permission('billing') then
    raise exception 'Billing permission is required';
  end if;
  if coalesce(trim(p_customer->>'name'), '') = '' then
    raise exception 'Customer name is required';
  end if;

  insert into public.customers(name, phone, address, gst_number)
  values (
    trim(p_customer->>'name'),
    nullif(trim(p_customer->>'phone'), ''),
    nullif(trim(p_customer->>'address'), ''),
    nullif(trim(p_customer->>'gst_number'), '')
  )
  returning * into result;
  return result;
end;
$$;

revoke all on function public.record_sale(jsonb) from public, anon;
revoke all on function public.record_purchase(jsonb) from public, anon;
revoke all on function public.create_billing_customer(jsonb) from public, anon;
grant execute on function public.record_sale(jsonb) to authenticated;
grant execute on function public.record_purchase(jsonb) to authenticated;
grant execute on function public.create_billing_customer(jsonb) to authenticated;

-- Membership changes are performed only by the authenticated server route.
revoke execute on function public.grant_shop_admin(text) from authenticated;
revoke execute on function public.list_shop_members() from authenticated;
