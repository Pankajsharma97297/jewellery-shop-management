-- Allow Diamond as a product type for inventory and purchase-created products.
alter table public.products
  drop constraint if exists products_product_type_check;

alter table public.products
  add constraint products_product_type_check
  check (product_type in ('Gold', 'Silver', 'Diamond'));

create or replace function public.create_products_batch(p_products jsonb)
returns setof public.products
language plpgsql
security definer
set search_path = ''
as $$
declare
  item jsonb;
  v_name text;
  v_product_type text;
  v_category text;
  v_purity text;
  v_gross_weight numeric(12,3);
  v_net_weight numeric(12,3);
  v_purchase_price numeric(14,2);
  v_sale_price numeric(14,2);
  v_making_charge numeric(14,2);
  v_gst_rate numeric(5,2);
  v_image_url text;
  v_inserted public.products;
begin
  if not public.has_shop_permission('products') then
    raise exception 'Products permission is required';
  end if;
  if p_products is null or jsonb_typeof(p_products) <> 'array' then
    raise exception 'Products payload must be a JSON array';
  end if;
  if jsonb_array_length(p_products) = 0 then
    raise exception 'At least one product is required';
  end if;

  for item in select value from jsonb_array_elements(p_products)
  loop
    v_name := trim(coalesce(item->>'name', ''));
    if v_name = '' then raise exception 'Product name is required'; end if;

    v_product_type := trim(coalesce(item->>'product_type', ''));
    if v_product_type not in ('Gold', 'Silver', 'Diamond') then
      raise exception 'Product type must be Gold, Silver, or Diamond for "%"', v_name;
    end if;

    v_category := trim(coalesce(item->>'category', ''));
    if v_category = '' or length(v_category) > 80 then
      raise exception 'Enter a category of 1 to 80 characters for "%"', v_name;
    end if;
    v_purity := trim(coalesce(item->>'purity', ''));
    if v_purity = '' or length(v_purity) > 40 then
      raise exception 'Enter a purity of 1 to 40 characters for "%"', v_name;
    end if;

    if nullif(trim(coalesce(item->>'gross_weight', '')), '') is null
       or nullif(trim(coalesce(item->>'net_weight', '')), '') is null then
      raise exception 'Gross and net weight are required for "%"', v_name;
    end if;
    v_gross_weight := round((item->>'gross_weight')::numeric, 3);
    v_net_weight := round((item->>'net_weight')::numeric, 3);
    if v_gross_weight < 0 or v_net_weight < 0 or v_net_weight > v_gross_weight then
      raise exception 'Net weight must be non-negative and no greater than gross weight for "%"', v_name;
    end if;

    if nullif(trim(coalesce(item->>'purchase_price', '')), '') is null
       or nullif(trim(coalesce(item->>'sale_price', '')), '') is null
       or nullif(trim(coalesce(item->>'making_charge', '')), '') is null then
      raise exception 'Purchase price, selling price and making charges are required for "%"', v_name;
    end if;
    v_purchase_price := round((item->>'purchase_price')::numeric, 2);
    v_sale_price := round((item->>'sale_price')::numeric, 2);
    v_making_charge := round((item->>'making_charge')::numeric, 2);
    if v_purchase_price < 0 or v_sale_price < 0 or v_making_charge < 0 then
      raise exception 'Prices and making charges must be 0 or greater for "%"', v_name;
    end if;

    if nullif(trim(coalesce(item->>'gst_rate', '')), '') is null then
      v_gst_rate := null;
    else
      v_gst_rate := round((item->>'gst_rate')::numeric, 2);
      if v_gst_rate < 0 or v_gst_rate > 100 then
        raise exception 'GST rate must be between 0 and 100 for "%"', v_name;
      end if;
    end if;
    v_image_url := nullif(trim(coalesce(item->>'image_url', '')), '');

    insert into public.products (
      name, product_type, category, purity, gross_weight, net_weight,
      purchase_price, sale_price, making_charge, gst_rate, image_url
    )
    values (
      v_name, v_product_type, v_category, v_purity, v_gross_weight, v_net_weight,
      v_purchase_price, v_sale_price, v_making_charge, v_gst_rate, v_image_url
    )
    returning * into v_inserted;
    return next v_inserted;
  end loop;
  return;
end;
$$;

revoke all on function public.create_products_batch(jsonb) from public, anon;
grant execute on function public.create_products_batch(jsonb) to authenticated;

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
  quantity integer;
  v_category text;
  v_product_type text;
begin
  if not public.has_shop_permission('purchases') then
    raise exception 'Purchases permission is required';
  end if;
  if p_purchase is null
     or jsonb_typeof(coalesce(p_purchase->'items', '[]'::jsonb)) <> 'array'
     or jsonb_array_length(coalesce(p_purchase->'items', '[]'::jsonb)) = 0 then
    raise exception 'At least one purchase item is required';
  end if;

  insert into public.purchases(supplier_name, total, items)
  values (
    coalesce(p_purchase->>'supplier_name', ''),
    coalesce((p_purchase->>'total')::numeric, 0),
    coalesce(p_purchase->'items', '[]'::jsonb)
  )
  returning * into result;

  perform set_config('app.stock_change_reason', 'Purchase ' || result.id::text, true);
  for line in
    select value from jsonb_array_elements(coalesce(p_purchase->'items', '[]'::jsonb))
  loop
    quantity := coalesce((line->>'qty')::integer, 1);
    if quantity < 1 then raise exception 'Purchase quantity must be positive'; end if;
    if line ? 'product_id' then
      update public.products
      set stock_qty = stock_qty + quantity, updated_at = now()
      where id = (line->>'product_id')::uuid;
      if not found then raise exception 'Product not found in purchase'; end if;
    else
      v_category := coalesce(nullif(trim(line->>'category'), ''), 'Gold');
      v_product_type := coalesce(
        nullif(trim(line->>'product_type'), ''),
        case
          when v_category in ('Gold', 'Silver', 'Diamond') then v_category
          else 'Gold'
        end
      );
      if v_product_type not in ('Gold', 'Silver', 'Diamond') then
        raise exception 'Product type must be Gold, Silver, or Diamond';
      end if;
      insert into public.products(
        name, product_type, category, purity, gross_weight, net_weight,
        stock_qty, purchase_price, sale_price
      )
      values (
        coalesce(nullif(trim(line->>'name'), ''), 'Jewellery'),
        v_product_type,
        v_category,
        coalesce(line->>'purity', ''),
        coalesce((line->>'gross_weight')::numeric, 0),
        coalesce((line->>'net_weight')::numeric, 0),
        quantity,
        coalesce((line->>'purchase_price')::numeric, 0),
        coalesce((line->>'sale_price')::numeric, 0)
      )
      returning id into new_product_id;
    end if;
  end loop;
  return result;
end;
$$;

revoke all on function public.record_purchase(jsonb) from public, anon;
grant execute on function public.record_purchase(jsonb) to authenticated;
