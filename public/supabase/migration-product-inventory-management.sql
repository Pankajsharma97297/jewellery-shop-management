-- Separate product type from a free-form inventory category and support stock history.
alter table public.products
  add column if not exists product_type text,
  add column if not exists low_stock_threshold integer not null default 1,
  add column if not exists image_url text,
  add column if not exists gst_rate numeric(5,2);

update public.products
set product_type = case when category = 'Silver' then 'Silver' else 'Gold' end
where product_type is null;

update public.products
set low_stock_threshold = 1
where low_stock_threshold is null;

alter table public.products
  alter column product_type set default 'Gold',
  alter column product_type set not null,
  alter column low_stock_threshold set default 1,
  alter column low_stock_threshold set not null;

alter table public.products
  drop constraint if exists products_category_check;

alter table public.products
  add constraint products_category_check
    check (length(btrim(category)) between 1 and 80);

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.products'::regclass
      and conname = 'products_product_type_check'
  ) then
    alter table public.products
      add constraint products_product_type_check check (product_type in ('Gold', 'Silver', 'Diamond'));
  end if;
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.products'::regclass
      and conname = 'products_low_stock_threshold_check'
  ) then
    alter table public.products
      add constraint products_low_stock_threshold_check check (low_stock_threshold >= 0);
  end if;
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.products'::regclass
      and conname = 'products_gst_rate_check'
  ) then
    alter table public.products
      add constraint products_gst_rate_check
      check (gst_rate is null or (gst_rate >= 0 and gst_rate <= 100));
  end if;
end;
$$;

create table if not exists public.stock_movements (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.products(id) on delete restrict,
  quantity_change integer not null default 0,
  stock_after integer not null check (stock_after >= 0),
  weight_change numeric(14,3) not null default 0,
  weight_after numeric(14,3) not null check (weight_after >= 0),
  reason text not null,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  constraint stock_movements_change_check
    check (quantity_change <> 0 or weight_change <> 0)
);

create index if not exists stock_movements_product_created_idx
  on public.stock_movements (product_id, created_at desc);
create index if not exists stock_movements_created_idx
  on public.stock_movements (created_at desc);

alter table public.stock_movements enable row level security;
drop policy if exists "product managers read stock movements" on public.stock_movements;
create policy "product managers read stock movements"
  on public.stock_movements for select to authenticated
  using (
    public.has_shop_permission('products')
    or public.has_shop_permission('reports')
  );
grant select on public.stock_movements to authenticated;

create or replace function public.log_product_stock_movement()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_reason text;
  v_quantity_change integer;
  v_weight_change numeric(14,3);
begin
  if tg_op = 'INSERT' then
    v_quantity_change := new.stock_qty;
    v_weight_change := round(new.net_weight * new.stock_qty, 3);
    v_reason := nullif(current_setting('app.stock_change_reason', true), '');
    if v_quantity_change = 0 and v_weight_change = 0 then
      return new;
    end if;
  else
    if old.stock_qty is not distinct from new.stock_qty
       and old.net_weight is not distinct from new.net_weight then
      return new;
    end if;
    v_quantity_change := new.stock_qty - old.stock_qty;
    v_weight_change := round(
      (new.net_weight * new.stock_qty) - (old.net_weight * old.stock_qty),
      3
    );
    v_reason := nullif(current_setting('app.stock_change_reason', true), '');
  end if;

  insert into public.stock_movements (
    product_id,
    quantity_change,
    stock_after,
    weight_change,
    weight_after,
    reason,
    created_by
  )
  values (
    new.id,
    v_quantity_change,
    new.stock_qty,
    v_weight_change,
    round(new.net_weight * new.stock_qty, 3),
    coalesce(v_reason, case when tg_op = 'INSERT' then 'Opening stock' else 'Inventory updated' end),
    auth.uid()
  );

  return new;
end;
$$;

drop trigger if exists products_stock_movement_audit on public.products;
create trigger products_stock_movement_audit
  after insert or update of stock_qty, net_weight on public.products
  for each row execute function public.log_product_stock_movement();

revoke all on function public.log_product_stock_movement() from public, anon, authenticated;

create or replace function public.adjust_product_stock(
  p_product_id uuid,
  p_quantity_delta integer,
  p_reason text,
  p_low_stock_threshold integer default null
)
returns public.products
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_product public.products;
begin
  if not public.has_shop_permission('products') then
    raise exception 'Products permission is required';
  end if;
  if p_quantity_delta is null then
    raise exception 'Stock adjustment is required';
  end if;
  if p_quantity_delta = 0 and p_low_stock_threshold is null then
    raise exception 'Enter a stock change or an alert threshold';
  end if;
  if p_low_stock_threshold is not null and p_low_stock_threshold < 0 then
    raise exception 'Low stock threshold must be 0 or greater';
  end if;
  if coalesce(length(btrim(p_reason)), 0) > 200 then
    raise exception 'Stock adjustment reason must be 200 characters or fewer';
  end if;

  select * into v_product
  from public.products
  where id = p_product_id
  for update;
  if not found then
    raise exception 'Product not found';
  end if;
  if v_product.stock_qty + p_quantity_delta < 0 then
    raise exception 'Stock cannot be reduced below zero';
  end if;

  perform set_config(
    'app.stock_change_reason',
    coalesce(nullif(btrim(p_reason), ''), 'Manual stock adjustment'),
    true
  );

  update public.products
  set stock_qty = stock_qty + p_quantity_delta,
      low_stock_threshold = coalesce(p_low_stock_threshold, low_stock_threshold),
      updated_at = now()
  where id = p_product_id
  returning * into v_product;

  return v_product;
end;
$$;

revoke all on function public.adjust_product_stock(uuid, integer, text, integer) from public, anon;
grant execute on function public.adjust_product_stock(uuid, integer, text, integer) to authenticated;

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
    select * into locked_product
    from public.products
    where id = (line->>'product_id')::uuid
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

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'product-images',
  'product-images',
  true,
  5242880,
  array['image/jpeg', 'image/png', 'image/webp', 'image/avif']
)
on conflict (id) do update
set public = excluded.public,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "public read product images" on storage.objects;
create policy "public read product images"
  on storage.objects for select to public
  using (bucket_id = 'product-images');

drop policy if exists "product managers upload product images" on storage.objects;
create policy "product managers upload product images"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'product-images'
    and (storage.foldername(name))[1] = auth.uid()::text
    and public.has_shop_permission('products')
  );

drop policy if exists "product managers update product images" on storage.objects;
create policy "product managers update product images"
  on storage.objects for update to authenticated
  using (
    bucket_id = 'product-images'
    and (storage.foldername(name))[1] = auth.uid()::text
    and public.has_shop_permission('products')
  )
  with check (
    bucket_id = 'product-images'
    and (storage.foldername(name))[1] = auth.uid()::text
    and public.has_shop_permission('products')
  );

drop policy if exists "product managers delete product images" on storage.objects;
create policy "product managers delete product images"
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'product-images'
    and (storage.foldername(name))[1] = auth.uid()::text
    and public.has_shop_permission('products')
  );
