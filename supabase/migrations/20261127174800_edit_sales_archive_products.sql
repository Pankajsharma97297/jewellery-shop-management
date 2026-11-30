alter table public.products
  add column if not exists is_active boolean not null default true;

create index if not exists products_active_name_idx
  on public.products (name)
  where is_active;

create or replace function public.set_product_active(
  p_product_id uuid,
  p_is_active boolean
)
returns public.products
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_product public.products;
begin
  if auth.uid() is null then
    raise exception 'Sign in before changing product availability';
  end if;
  if not public.has_shop_permission('products') then
    raise exception 'Products permission is required';
  end if;
  if p_product_id is null or p_is_active is null then
    raise exception 'Product and availability are required';
  end if;

  select * into v_product
  from public.products
  where id = p_product_id
  for update;
  if not found then
    raise exception 'Product not found';
  end if;

  update public.products
  set is_active = p_is_active,
      updated_at = now()
  where id = p_product_id
  returning * into v_product;

  return v_product;
end;
$$;

revoke all on function public.set_product_active(uuid, boolean) from public, anon;
grant execute on function public.set_product_active(uuid, boolean) to authenticated;

create or replace function public.update_sale(
  p_sale_id uuid,
  p_sale jsonb
)
returns public.sales
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_sale public.sales;
  v_product public.products;
  v_line jsonb;
  v_product_id uuid;
  v_old_customer_id uuid;
  v_new_customer_id uuid;
  v_received numeric;
  v_old_due numeric;
  v_new_due numeric;
  v_old_quantity integer;
  v_new_quantity integer;
  v_next_stock integer;
  v_payment_count integer;
  v_payment_id uuid;
begin
  if auth.uid() is null then
    raise exception 'Sign in before editing invoices';
  end if;
  if not public.has_shop_permission('billing') then
    raise exception 'Billing permission is required';
  end if;
  if p_sale_id is null or p_sale is null then
    raise exception 'Invoice ID and updated invoice details are required';
  end if;

  select * into v_sale
  from public.sales
  where id = p_sale_id
  for update;
  if not found then
    raise exception 'Invoice not found';
  end if;
  v_old_customer_id := v_sale.customer_id;
  if jsonb_typeof(p_sale->'items') is distinct from 'array' then
    raise exception 'Invoice items must be a JSON array';
  end if;
  if jsonb_array_length(p_sale->'items') = 0 then
    raise exception 'At least one invoice item is required';
  end if;

  for v_line in select value from jsonb_array_elements(p_sale->'items')
  loop
    if jsonb_typeof(v_line) is distinct from 'object'
       or coalesce(v_line->>'product_id', '') = '' then
      raise exception 'Every invoice item must reference a product';
    end if;
    perform (v_line->>'product_id')::uuid;
    if coalesce((v_line->>'qty')::integer, 1) < 1 then
      raise exception 'Quantity must be positive';
    end if;
    if coalesce((v_line->>'gross_weight')::numeric, 0) < 0
       or coalesce((v_line->>'net_weight')::numeric, 0) < 0
       or coalesce((v_line->>'rate')::numeric, 0) < 0
       or coalesce((v_line->>'making')::numeric, 0) < 0
       or coalesce((v_line->>'wastage')::numeric, 0) < 0 then
      raise exception 'Invoice item weights and prices cannot be negative';
    end if;
  end loop;

  v_new_customer_id := nullif(p_sale->>'customer_id', '')::uuid;
  v_received := round(
    least(
      greatest(coalesce((p_sale->>'received_amount')::numeric, 0), 0),
      greatest(coalesce((p_sale->>'total')::numeric, 0), 0)
    ),
    2
  );
  v_old_due := greatest(v_sale.total - v_sale.received_amount, 0);
  v_new_due := greatest(coalesce((p_sale->>'total')::numeric, 0) - v_received, 0);

  for v_product_id in
    select product_id
    from (
      select (old_item.value->>'product_id')::uuid as product_id
      from jsonb_array_elements(coalesce(v_sale.items, '[]'::jsonb)) as old_item(value)
      where coalesce(old_item.value->>'product_id', '') <> ''
      union
      select (new_item.value->>'product_id')::uuid as product_id
      from jsonb_array_elements(p_sale->'items') as new_item(value)
    ) as affected_products
    order by product_id
  loop
    select coalesce(sum((old_item.value->>'qty')::integer), 0)::integer
      into v_old_quantity
    from jsonb_array_elements(coalesce(v_sale.items, '[]'::jsonb)) as old_item(value)
    where nullif(old_item.value->>'product_id', '')::uuid = v_product_id;

    select coalesce(sum((new_item.value->>'qty')::integer), 0)::integer
      into v_new_quantity
    from jsonb_array_elements(p_sale->'items') as new_item(value)
    where (new_item.value->>'product_id')::uuid = v_product_id;

    select * into v_product
    from public.products
    where id = v_product_id
    for update;
    if not found then
      if v_new_quantity > 0 then
        raise exception 'Product % no longer exists', v_product_id;
      end if;
      continue;
    end if;

    if not v_product.is_active and v_new_quantity > v_old_quantity then
      raise exception 'Product "%" is archived; restore it before increasing this invoice item quantity', v_product.name;
    end if;

    v_next_stock := v_product.stock_qty + v_old_quantity - v_new_quantity;
    if v_next_stock < 0 then
      raise exception 'Insufficient stock for product "%"', v_product.name;
    end if;
    if v_next_stock <> v_product.stock_qty then
      perform set_config('app.stock_change_reason', 'Edit invoice ' || v_sale.invoice_no, true);
      update public.products
      set stock_qty = v_next_stock,
          updated_at = now()
      where id = v_product_id;
    end if;
  end loop;

  select count(*)::integer into v_payment_count
  from public.payments
  where sale_id = p_sale_id;
  if v_payment_count > 1 then
    raise exception 'This invoice has multiple payment records; edit is blocked to preserve payment history';
  end if;
  if v_payment_count = 1 then
    select id into v_payment_id
    from public.payments
    where sale_id = p_sale_id
    for update;
  end if;

  update public.sales
  set customer_id = v_new_customer_id,
      customer_name = coalesce(nullif(p_sale->>'customer_name', ''), 'Walk-in Customer'),
      customer_phone = nullif(p_sale->>'customer_phone', ''),
      subtotal = coalesce((p_sale->>'subtotal')::numeric, 0),
      discount = coalesce((p_sale->>'discount')::numeric, 0),
      tax = coalesce((p_sale->>'tax')::numeric, 0),
      total = coalesce((p_sale->>'total')::numeric, 0),
      payment_mode = coalesce(p_sale->>'payment_mode', 'Cash'),
      received_amount = v_received,
      items = p_sale->'items'
  where id = p_sale_id
  returning * into v_sale;

  delete from public.invoice_items where sale_id = p_sale_id;
  for v_line in select value from jsonb_array_elements(p_sale->'items')
  loop
    insert into public.invoice_items(
      sale_id, product_id, product_name, category, purity, gross_weight,
      net_weight, rate, quantity, making_charge, wastage, line_total
    )
    values (
      p_sale_id,
      (v_line->>'product_id')::uuid,
      coalesce(v_line->>'name', 'Jewellery'),
      coalesce(v_line->>'category', ''),
      coalesce(v_line->>'purity', ''),
      coalesce((v_line->>'gross_weight')::numeric, 0),
      coalesce((v_line->>'net_weight')::numeric, 0),
      coalesce((v_line->>'rate')::numeric, 0),
      coalesce((v_line->>'qty')::integer, 1),
      coalesce((v_line->>'making')::numeric, 0),
      coalesce((v_line->>'wastage')::numeric, 0),
      (
        coalesce((v_line->>'rate')::numeric, 0) * coalesce((v_line->>'net_weight')::numeric, 0)
        + coalesce((v_line->>'making')::numeric, 0)
        + coalesce((v_line->>'wastage')::numeric, 0)
      ) * coalesce((v_line->>'qty')::integer, 1)
    );
  end loop;

  if v_payment_count = 1 and v_received > 0 then
    update public.payments
    set amount = v_received,
        payment_mode = v_sale.payment_mode
    where id = v_payment_id;
  elsif v_payment_count = 1 then
    delete from public.payments where id = v_payment_id;
  elsif v_received > 0 then
    insert into public.payments(sale_id, amount, payment_mode)
    values (p_sale_id, v_received, v_sale.payment_mode);
  end if;

  if v_old_customer_id is not distinct from v_new_customer_id then
    if v_new_customer_id is not null then
      update public.customers
      set outstanding = greatest(0, outstanding + v_new_due - v_old_due)
      where id = v_new_customer_id;
    end if;
  else
    if v_old_customer_id is not null then
      update public.customers
      set outstanding = greatest(0, outstanding - v_old_due)
      where id = v_old_customer_id;
    end if;
    if v_new_customer_id is not null then
      update public.customers
      set outstanding = outstanding + v_new_due
      where id = v_new_customer_id;
    end if;
  end if;

  return v_sale;
end;
$$;

revoke all on function public.update_sale(uuid, jsonb) from public, anon;
grant execute on function public.update_sale(uuid, jsonb) to authenticated;
