-- Add optional gst_rate to products and provide an atomic batch insert RPC.
-- Preserves all existing CHECK constraints (including net_weight <= gross_weight).

alter table public.products
  add column if not exists gst_rate numeric(5,2);

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.products'::regclass
      and conname = 'products_gst_rate_check'
  ) then
    alter table public.products
      add constraint products_gst_rate_check
      check (gst_rate is null or (gst_rate >= 0 and gst_rate <= 100));
  end if;
end;
$$;

create or replace function public.create_products_batch(p_products jsonb)
returns setof public.products
language plpgsql
security definer
set search_path = ''
as $$
declare
  item jsonb;
  v_name text;
  v_category text;
  v_purity text;
  v_gross_weight numeric(12,3);
  v_net_weight numeric(12,3);
  v_stock_qty integer;
  v_purchase_price numeric(14,2);
  v_sale_price numeric(14,2);
  v_making_charge numeric(14,2);
  v_wastage numeric(14,2);
  v_gst_rate numeric(5,2);
  v_barcode text;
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

  for item in
    select value from jsonb_array_elements(p_products)
  loop
    v_name := trim(coalesce(item->>'name', ''));
    if v_name = '' then
      raise exception 'Product name is required';
    end if;

    v_category := trim(coalesce(item->>'category', ''));
    if v_category not in ('Gold', 'Silver', 'Diamond', 'Other') then
      raise exception 'Category must be Gold, Silver, Diamond, or Other for "%"', v_name;
    end if;

    v_purity := trim(coalesce(item->>'purity', ''));

    if nullif(trim(coalesce(item->>'gross_weight', '')), '') is null then
      raise exception 'Gross weight is required for "%"', v_name;
    end if;
    v_gross_weight := round((item->>'gross_weight')::numeric, 3);
    if v_gross_weight < 0 then
      raise exception 'Gross weight cannot be negative for "%"', v_name;
    end if;

    if nullif(trim(coalesce(item->>'net_weight', '')), '') is null then
      raise exception 'Net weight is required for "%"', v_name;
    end if;
    v_net_weight := round((item->>'net_weight')::numeric, 3);
    if v_net_weight < 0 then
      raise exception 'Net weight cannot be negative for "%"', v_name;
    end if;
    if v_net_weight > v_gross_weight then
      raise exception 'Net weight (%) cannot exceed gross weight (%) for "%"', v_net_weight, v_gross_weight, v_name;
    end if;

    if nullif(trim(coalesce(item->>'stock_qty', '')), '') is null then
      raise exception 'Stock quantity is required for "%"', v_name;
    end if;
    if ((item->>'stock_qty')::numeric) <> trunc((item->>'stock_qty')::numeric) then
      raise exception 'Stock quantity must be a whole number for "%"', v_name;
    end if;
    v_stock_qty := (item->>'stock_qty')::integer;
    if v_stock_qty < 0 then
      raise exception 'Stock quantity cannot be negative for "%"', v_name;
    end if;

    v_purchase_price := round(coalesce(nullif(trim(coalesce(item->>'purchase_price', '')), '')::numeric, 0), 2);
    if v_purchase_price < 0 then
      raise exception 'Purchase price cannot be negative for "%"', v_name;
    end if;

    if nullif(trim(coalesce(item->>'sale_price', '')), '') is null then
      raise exception 'Sale price is required for "%"', v_name;
    end if;
    v_sale_price := round((item->>'sale_price')::numeric, 2);
    if v_sale_price < 0 then
      raise exception 'Sale price cannot be negative for "%"', v_name;
    end if;

    v_making_charge := round(coalesce(nullif(trim(coalesce(item->>'making_charge', '')), '')::numeric, 0), 2);
    if v_making_charge < 0 then
      raise exception 'Making charge cannot be negative for "%"', v_name;
    end if;

    v_wastage := round(coalesce(nullif(trim(coalesce(item->>'wastage', '')), '')::numeric, 0), 2);
    if v_wastage < 0 then
      raise exception 'Wastage cannot be negative for "%"', v_name;
    end if;

    if nullif(trim(coalesce(item->>'gst_rate', '')), '') is null then
      v_gst_rate := null;
    else
      v_gst_rate := round((item->>'gst_rate')::numeric, 2);
      if v_gst_rate < 0 or v_gst_rate > 100 then
        raise exception 'GST rate must be between 0 and 100 for "%"', v_name;
      end if;
    end if;

    v_barcode := nullif(trim(coalesce(item->>'barcode', '')), '');
    v_image_url := nullif(trim(coalesce(item->>'image_url', '')), '');

    insert into public.products (
      name,
      category,
      purity,
      gross_weight,
      net_weight,
      stock_qty,
      purchase_price,
      sale_price,
      making_charge,
      wastage,
      gst_rate,
      barcode,
      image_url
    )
    values (
      v_name,
      v_category,
      v_purity,
      v_gross_weight,
      v_net_weight,
      v_stock_qty,
      v_purchase_price,
      v_sale_price,
      v_making_charge,
      v_wastage,
      v_gst_rate,
      v_barcode,
      v_image_url
    )
    returning * into v_inserted;

    return next v_inserted;
  end loop;

  return;
end;
$$;

revoke all on function public.create_products_batch(jsonb) from public, anon;
grant execute on function public.create_products_batch(jsonb) to authenticated;
