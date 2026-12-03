-- Allow custom out-of-stock bill line items (nullable product_id) in record_sale and update_sale.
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
  v_product_id uuid;
  v_is_custom boolean;
  quantity integer;
  received numeric;
begin
  if not public.has_shop_permission('billing') then
    raise exception 'Billing permission is required';
  end if;
  if p_sale is null or coalesce(p_sale->>'invoice_no', '') = '' then
    raise exception 'Invoice number is required';
  end if;
  if jsonb_typeof(coalesce(p_sale->'items', '[]'::jsonb)) <> 'array'
     or jsonb_array_length(coalesce(p_sale->'items', '[]'::jsonb)) = 0 then
    raise exception 'At least one invoice item is required';
  end if;
  if exists (select 1 from public.sales where invoice_no = p_sale->>'invoice_no') then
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

  for line in select value from jsonb_array_elements(p_sale->'items')
  loop
    quantity := coalesce((line->>'qty')::integer, 1);
    if quantity < 1 then raise exception 'Quantity must be positive'; end if;

    v_product_id := nullif(trim(coalesce(line->>'product_id', '')), '')::uuid;
    v_is_custom := coalesce((line->>'is_custom')::boolean, false) or v_product_id is null;

    if not v_is_custom then
      select * into locked_product
      from public.products
      where id = v_product_id
      for update;
      if not found or locked_product.stock_qty < quantity then
        raise exception 'Insufficient stock for %', coalesce(line->>'name', 'invoice item');
      end if;

      perform set_config('app.stock_change_reason', 'Sale invoice ' || result.invoice_no, true);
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
    else
      insert into public.invoice_items(
        sale_id, product_id, product_name, category, purity, gross_weight,
        net_weight, rate, quantity, making_charge, wastage, line_total
      )
      values (
        result.id, null,
        coalesce(nullif(trim(line->>'name'), ''), 'Custom Jewellery'),
        coalesce(line->>'category', 'Gold'),
        coalesce(line->>'purity', ''),
        coalesce((line->>'gross_weight')::numeric, 0),
        coalesce((line->>'net_weight')::numeric, 0),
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
    end if;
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

revoke all on function public.record_sale(jsonb) from public, anon;
grant execute on function public.record_sale(jsonb) to authenticated;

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
    if jsonb_typeof(v_line) is distinct from 'object' then
      raise exception 'Every invoice item must be an object';
    end if;
    if nullif(trim(coalesce(v_line->>'product_id', '')), '') is not null then
      perform (v_line->>'product_id')::uuid;
    end if;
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
      select nullif(trim(coalesce(old_item.value->>'product_id', '')), '')::uuid as product_id
      from jsonb_array_elements(coalesce(v_sale.items, '[]'::jsonb)) as old_item(value)
      where nullif(trim(coalesce(old_item.value->>'product_id', '')), '') is not null
        and not coalesce((old_item.value->>'is_custom')::boolean, false)
      union
      select nullif(trim(coalesce(new_item.value->>'product_id', '')), '')::uuid as product_id
      from jsonb_array_elements(p_sale->'items') as new_item(value)
      where nullif(trim(coalesce(new_item.value->>'product_id', '')), '') is not null
        and not coalesce((new_item.value->>'is_custom')::boolean, false)
    ) as affected_products
    where product_id is not null
    order by product_id
  loop
    select coalesce(sum((old_item.value->>'qty')::integer), 0)::integer
      into v_old_quantity
    from jsonb_array_elements(coalesce(v_sale.items, '[]'::jsonb)) as old_item(value)
    where nullif(trim(coalesce(old_item.value->>'product_id', '')), '')::uuid = v_product_id
      and not coalesce((old_item.value->>'is_custom')::boolean, false);

    select coalesce(sum((new_item.value->>'qty')::integer), 0)::integer
      into v_new_quantity
    from jsonb_array_elements(p_sale->'items') as new_item(value)
    where nullif(trim(coalesce(new_item.value->>'product_id', '')), '')::uuid = v_product_id
      and not coalesce((new_item.value->>'is_custom')::boolean, false);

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
      case
        when coalesce((v_line->>'is_custom')::boolean, false) then null
        else nullif(trim(coalesce(v_line->>'product_id', '')), '')::uuid
      end,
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
