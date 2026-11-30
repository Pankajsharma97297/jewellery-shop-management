-- Add supplier GST details and permission-checked profile/deletion operations.
alter table public.suppliers
  add column if not exists gst_number text;

create or replace function public.update_customer_profile(
  p_customer_id uuid,
  p_name text,
  p_phone text,
  p_address text,
  p_gst_number text
)
returns public.customers
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_customer public.customers;
  v_gst_number text;
begin
  if not public.has_shop_permission('customers') then
    raise exception 'Customer management permission is required';
  end if;
  if coalesce(length(btrim(p_name)), 0) = 0 then
    raise exception 'Customer name is required';
  end if;
  v_gst_number := nullif(upper(regexp_replace(btrim(coalesce(p_gst_number, '')), '\s+', '', 'g')), '');
  if v_gst_number is not null
     and v_gst_number !~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$' then
    raise exception 'Enter a valid 15-character GSTIN';
  end if;

  select * into v_customer
  from public.customers
  where id = p_customer_id
  for update;
  if not found then
    raise exception 'Customer not found';
  end if;
  if v_customer.name is distinct from btrim(p_name) and exists (
    select 1
    from public.sales as sale
    where sale.customer_id is null
      and lower(btrim(sale.customer_name)) = lower(btrim(v_customer.name))
      and exists (
        select 1 from public.customers as other_customer
        where lower(btrim(other_customer.name)) = lower(btrim(v_customer.name))
          and other_customer.id <> p_customer_id
      )
  ) then
    raise exception 'Customer has legacy invoices shared by another customer with the same name; rename is blocked to protect invoice history';
  end if;
  if v_customer.name is distinct from btrim(p_name) then
    update public.sales
    set customer_id = p_customer_id
    where customer_id is null
      and lower(btrim(customer_name)) = lower(btrim(v_customer.name));
  end if;

  update public.customers
  set name = btrim(p_name),
      phone = nullif(btrim(coalesce(p_phone, '')), ''),
      address = nullif(btrim(coalesce(p_address, '')), ''),
      gst_number = v_gst_number
  where id = p_customer_id
  returning * into v_customer;
  return v_customer;
end;
$$;

create or replace function public.delete_customer_if_unlinked(p_customer_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_customer public.customers;
begin
  if not public.has_shop_permission('customers') then
    raise exception 'Customer management permission is required';
  end if;

  select * into v_customer
  from public.customers
  where id = p_customer_id
  for update;
  if not found then
    raise exception 'Customer not found';
  end if;

  if exists (
    select 1
    from public.sales
    where customer_id = p_customer_id
       or (customer_id is null and lower(btrim(customer_name)) = lower(btrim(v_customer.name)))
  ) then
    raise exception 'Customer is linked to invoice or payment history and cannot be deleted';
  end if;

  delete from public.customers where id = p_customer_id;
end;
$$;

create or replace function public.update_supplier_profile(
  p_supplier_id uuid,
  p_name text,
  p_phone text,
  p_address text,
  p_gst_number text
)
returns public.suppliers
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_supplier public.suppliers;
  v_old_name text;
  v_name text;
  v_gst_number text;
begin
  if not public.has_shop_permission('suppliers') then
    raise exception 'Supplier management permission is required';
  end if;
  v_name := btrim(coalesce(p_name, ''));
  if v_name = '' then
    raise exception 'Supplier name is required';
  end if;
  v_gst_number := nullif(upper(regexp_replace(btrim(coalesce(p_gst_number, '')), '\s+', '', 'g')), '');
  if v_gst_number is not null
     and v_gst_number !~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$' then
    raise exception 'Enter a valid 15-character GSTIN';
  end if;

  select * into v_supplier
  from public.suppliers
  where id = p_supplier_id
  for update;
  if not found then
    raise exception 'Supplier not found';
  end if;
  v_old_name := v_supplier.name;

  if v_old_name is distinct from v_name and exists (
    select 1
    from public.purchases as purchase
    where purchase.supplier_id is null
      and lower(btrim(purchase.supplier_name)) = lower(btrim(v_old_name))
      and exists (
        select 1 from public.suppliers as other_supplier
        where lower(btrim(other_supplier.name)) = lower(btrim(v_old_name))
          and other_supplier.id <> p_supplier_id
      )
  ) then
    raise exception 'Supplier has legacy purchases shared by another supplier with the same name; rename is blocked to protect purchase history';
  end if;

  update public.suppliers
  set name = v_name,
      phone = nullif(btrim(coalesce(p_phone, '')), ''),
      address = nullif(btrim(coalesce(p_address, '')), ''),
      gst_number = v_gst_number
  where id = p_supplier_id
  returning * into v_supplier;

  if v_old_name is distinct from v_name then
    update public.purchases
    set supplier_name = v_name
    where supplier_id = p_supplier_id;

    update public.purchases
    set supplier_name = v_name,
        supplier_id = p_supplier_id
    where supplier_id is null
      and lower(btrim(supplier_name)) = lower(btrim(v_old_name));
  end if;

  return v_supplier;
end;
$$;

create or replace function public.delete_supplier_if_unlinked(p_supplier_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_supplier public.suppliers;
begin
  if not public.has_shop_permission('suppliers') then
    raise exception 'Supplier management permission is required';
  end if;

  select * into v_supplier
  from public.suppliers
  where id = p_supplier_id
  for update;
  if not found then
    raise exception 'Supplier not found';
  end if;

  if exists (
    select 1
    from public.purchases
    where supplier_id = p_supplier_id
       or (supplier_id is null and lower(btrim(supplier_name)) = lower(btrim(v_supplier.name)))
  ) then
    raise exception 'Supplier is linked to purchase history and cannot be deleted';
  end if;

  delete from public.suppliers where id = p_supplier_id;
end;
$$;

revoke all on function public.update_customer_profile(uuid, text, text, text, text) from public, anon;
revoke all on function public.delete_customer_if_unlinked(uuid) from public, anon;
revoke all on function public.update_supplier_profile(uuid, text, text, text, text) from public, anon;
revoke all on function public.delete_supplier_if_unlinked(uuid) from public, anon;
grant execute on function public.update_customer_profile(uuid, text, text, text, text) to authenticated;
grant execute on function public.delete_customer_if_unlinked(uuid) to authenticated;
grant execute on function public.update_supplier_profile(uuid, text, text, text, text) to authenticated;
grant execute on function public.delete_supplier_if_unlinked(uuid) to authenticated;
