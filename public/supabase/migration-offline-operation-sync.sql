create table if not exists public.offline_operation_receipts (
  operation_id uuid primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  operation_kind text not null,
  payload jsonb not null,
  result jsonb not null,
  created_at timestamptz not null default now()
);

alter table public.offline_operation_receipts enable row level security;
revoke all on table public.offline_operation_receipts from public, anon, authenticated;

create or replace function public.apply_offline_operation(
  p_operation_id uuid,
  p_kind text,
  p_payload jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_existing_user uuid;
  v_existing_kind text;
  v_existing_payload jsonb;
  v_result jsonb;
  v_customer public.customers;
  v_product public.products;
  v_purchase public.purchases;
  v_expected jsonb;
  v_line jsonb;
  v_products jsonb := '[]'::jsonb;
  v_quantity integer;
  v_product_id uuid;
  v_category text;
  v_product_type text;
begin
  if v_user_id is null then
    raise exception 'Sign in before syncing offline operations';
  end if;
  if p_operation_id is null or p_kind is null or p_payload is null then
    raise exception 'Offline operation ID, kind, and payload are required';
  end if;

  if p_kind = 'sale.create' then
    if not public.has_shop_permission('billing') then
      raise exception 'Billing permission is required';
    end if;
  elsif p_kind = 'customer.create.billing' then
    if not public.has_shop_permission('billing') then
      raise exception 'Billing permission is required';
    end if;
  elsif p_kind = 'customer.create.manager' then
    if not public.has_shop_permission('customers') then
      raise exception 'Customers permission is required';
    end if;
  elsif p_kind in ('product.create', 'product.update', 'stock.adjust') then
    if not public.has_shop_permission('products') then
      raise exception 'Products permission is required';
    end if;
  elsif p_kind = 'purchase.create' then
    if not public.has_shop_permission('purchases') then
      raise exception 'Purchases permission is required';
    end if;
  else
    raise exception 'Unsupported offline operation kind: %', p_kind;
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_operation_id::text, 0));
  select user_id, operation_kind, payload, result
    into v_existing_user, v_existing_kind, v_existing_payload, v_result
  from public.offline_operation_receipts
  where operation_id = p_operation_id
  for update;

  if found then
    if v_existing_user <> v_user_id
       or v_existing_kind <> p_kind
       or v_existing_payload is distinct from p_payload then
      raise exception 'Offline operation ID has already been used for a different operation';
    end if;
    return v_result;
  end if;

  if p_kind = 'sale.create' then
    select to_jsonb(public.record_sale(p_payload)) into v_result;
  elsif p_kind in ('customer.create.billing', 'customer.create.manager') then
    if coalesce(trim(p_payload->>'name'), '') = '' then
      raise exception 'Customer name is required';
    end if;
    insert into public.customers (id, name, phone, address, gst_number)
    values (
      (p_payload->>'id')::uuid,
      trim(p_payload->>'name'),
      nullif(trim(p_payload->>'phone'), ''),
      nullif(trim(p_payload->>'address'), ''),
      nullif(trim(p_payload->>'gst_number'), '')
    )
    returning * into v_customer;
    v_result := to_jsonb(v_customer);
  elsif p_kind = 'product.create' then
    if coalesce(trim(p_payload->>'name'), '') = '' then
      raise exception 'Product name is required';
    end if;
    insert into public.products (
      id, name, product_type, category, purity, gross_weight, net_weight,
      stock_qty, purchase_price, sale_price, making_charge, gst_rate, image_url
    )
    values (
      (p_payload->>'id')::uuid,
      trim(p_payload->>'name'),
      p_payload->>'product_type',
      trim(p_payload->>'category'),
      trim(p_payload->>'purity'),
      (p_payload->>'gross_weight')::numeric,
      (p_payload->>'net_weight')::numeric,
      coalesce((p_payload->>'stock_qty')::integer, 0),
      coalesce((p_payload->>'purchase_price')::numeric, 0),
      (p_payload->>'sale_price')::numeric,
      coalesce((p_payload->>'making_charge')::numeric, 0),
      nullif(p_payload->>'gst_rate', '')::numeric,
      nullif(p_payload->>'image_url', '')
    )
    returning * into v_product;
    v_result := to_jsonb(v_product);
  elsif p_kind = 'product.update' then
    v_product_id := (p_payload->>'id')::uuid;
    v_expected := p_payload->'expected';
    select * into v_product
    from public.products
    where id = v_product_id
    for update;
    if not found then
      raise exception 'Product no longer exists';
    end if;
    if v_expected is null
       or v_product.name is distinct from (v_expected->>'name')
       or v_product.product_type is distinct from (v_expected->>'product_type')
       or v_product.category is distinct from (v_expected->>'category')
       or v_product.purity is distinct from (v_expected->>'purity')
       or v_product.gross_weight is distinct from (v_expected->>'gross_weight')::numeric
       or v_product.net_weight is distinct from (v_expected->>'net_weight')::numeric
       or v_product.purchase_price is distinct from (v_expected->>'purchase_price')::numeric
       or v_product.sale_price is distinct from (v_expected->>'sale_price')::numeric
       or v_product.making_charge is distinct from (v_expected->>'making_charge')::numeric
       or v_product.gst_rate is distinct from nullif(v_expected->>'gst_rate', '')::numeric
       or v_product.image_url is distinct from nullif(v_expected->>'image_url', '') then
      raise exception 'Product changed on the server; refresh inventory before retrying';
    end if;
    update public.products
    set name = trim(p_payload->>'name'),
        product_type = p_payload->>'product_type',
        category = trim(p_payload->>'category'),
        purity = trim(p_payload->>'purity'),
        gross_weight = (p_payload->>'gross_weight')::numeric,
        net_weight = (p_payload->>'net_weight')::numeric,
        purchase_price = (p_payload->>'purchase_price')::numeric,
        sale_price = (p_payload->>'sale_price')::numeric,
        making_charge = (p_payload->>'making_charge')::numeric,
        gst_rate = nullif(p_payload->>'gst_rate', '')::numeric,
        image_url = nullif(p_payload->>'image_url', ''),
        updated_at = now()
    where id = v_product_id
    returning * into v_product;
    v_result := to_jsonb(v_product);
  elsif p_kind = 'stock.adjust' then
    select to_jsonb(public.adjust_product_stock(
      (p_payload->>'product_id')::uuid,
      (p_payload->>'quantity_delta')::integer,
      p_payload->>'reason',
      nullif(p_payload->>'low_stock_threshold', '')::integer
    )) into v_result;
  elsif p_kind = 'purchase.create' then
    if coalesce(jsonb_typeof(p_payload->'items'), '') <> 'array' then
      raise exception 'Purchase items must be a JSON array';
    end if;
    if jsonb_array_length(p_payload->'items') = 0 then
      raise exception 'At least one purchase item is required';
    end if;
    insert into public.purchases (id, supplier_name, total, items)
    values (
      (p_payload->>'id')::uuid,
      coalesce(p_payload->>'supplier_name', ''),
      coalesce((p_payload->>'total')::numeric, 0),
      p_payload->'items'
    )
    returning * into v_purchase;

    perform set_config(
      'app.stock_change_reason',
      'Purchase ' || v_purchase.id::text,
      true
    );
    for v_line in select value from jsonb_array_elements(p_payload->'items')
    loop
      v_quantity := coalesce((v_line->>'qty')::integer, 1);
      if v_quantity < 1 then
        raise exception 'Purchase quantity must be positive';
      end if;
      if coalesce((v_line->>'new_product')::boolean, false) then
        v_category := coalesce(nullif(trim(v_line->>'category'), ''), 'Gold');
        v_product_type := coalesce(
          nullif(trim(v_line->>'product_type'), ''),
          case when v_category in ('Gold', 'Silver', 'Diamond') then v_category else 'Gold' end
        );
        insert into public.products (
          id, name, product_type, category, purity, gross_weight, net_weight,
          stock_qty, purchase_price, sale_price
        )
        values (
          (v_line->>'id')::uuid,
          coalesce(nullif(trim(v_line->>'name'), ''), 'Jewellery'),
          v_product_type,
          v_category,
          coalesce(v_line->>'purity', ''),
          coalesce((v_line->>'gross_weight')::numeric, 0),
          coalesce((v_line->>'net_weight')::numeric, 0),
          v_quantity,
          coalesce((v_line->>'purchase_price')::numeric, 0),
          coalesce((v_line->>'sale_price')::numeric, 0)
        )
        returning * into v_product;
      else
        select * into v_product
        from public.products
        where id = (v_line->>'product_id')::uuid
        for update;
        if not found then
          raise exception 'Product no longer exists in purchase';
        end if;
        update public.products
        set stock_qty = stock_qty + v_quantity,
            updated_at = now()
        where id = v_product.id
        returning * into v_product;
      end if;
      v_products := v_products || jsonb_build_array(to_jsonb(v_product));
    end loop;
    v_result := jsonb_build_object(
      'purchase', to_jsonb(v_purchase),
      'products', v_products
    );
  end if;

  insert into public.offline_operation_receipts (
    operation_id, user_id, operation_kind, payload, result
  )
  values (p_operation_id, v_user_id, p_kind, p_payload, v_result);

  return v_result;
end;
$$;

revoke all on function public.apply_offline_operation(uuid, text, jsonb) from public, anon;
grant execute on function public.apply_offline_operation(uuid, text, jsonb) to authenticated;
