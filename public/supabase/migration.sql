-- Naveen Jewellers initial data model. Apply in the Supabase SQL editor.
create extension if not exists pgcrypto;

create table if not exists public.customers (
  id uuid primary key default gen_random_uuid(), name text not null, phone text, address text,
  outstanding numeric(14,2) not null default 0 check (outstanding >= 0), created_at timestamptz not null default now()
);
create index if not exists customers_name_idx on public.customers (name);
create index if not exists customers_phone_idx on public.customers (phone);

create table if not exists public.suppliers (
  id uuid primary key default gen_random_uuid(), name text not null, phone text, address text, created_at timestamptz not null default now()
);
create index if not exists suppliers_name_idx on public.suppliers (name);

create table if not exists public.products (
  id uuid primary key default gen_random_uuid(), name text not null,
  category text not null check (category in ('Gold','Silver','Diamond','Other')), purity text not null default '',
  gross_weight numeric(12,3) not null default 0 check (gross_weight >= 0),
  net_weight numeric(12,3) not null default 0 check (net_weight >= 0 and net_weight <= gross_weight),
  stock_qty integer not null default 0 check (stock_qty >= 0),
  purchase_price numeric(14,2) not null default 0 check (purchase_price >= 0), sale_price numeric(14,2) not null default 0 check (sale_price >= 0),
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create index if not exists products_name_idx on public.products (name);
create index if not exists products_category_idx on public.products (category);

create table if not exists public.purchases (
  id uuid primary key default gen_random_uuid(), supplier_id uuid references public.suppliers(id) on delete set null,
  supplier_name text not null default '', total numeric(14,2) not null default 0 check (total >= 0),
  items jsonb not null default '[]'::jsonb, created_at timestamptz not null default now()
);
create index if not exists purchases_created_at_idx on public.purchases (created_at desc);

create table if not exists public.sales (
  id uuid primary key default gen_random_uuid(), invoice_no text not null unique,
  customer_id uuid references public.customers(id) on delete set null,
  customer_name text not null default 'Walk-in Customer', customer_phone text,
  subtotal numeric(14,2) not null default 0 check (subtotal >= 0), discount numeric(14,2) not null default 0 check (discount >= 0),
  tax numeric(14,2) not null default 0 check (tax >= 0), total numeric(14,2) not null default 0 check (total >= 0),
  payment_mode text not null default 'Cash' check (payment_mode in ('Cash','UPI','Card','Split','Other')),
  items jsonb not null default '[]'::jsonb, created_at timestamptz not null default now()
);
create index if not exists sales_created_at_idx on public.sales (created_at desc);
create index if not exists sales_customer_name_idx on public.sales (customer_name);

create table if not exists public.payments (
  id uuid primary key default gen_random_uuid(), sale_id uuid not null references public.sales(id) on delete cascade,
  amount numeric(14,2) not null check (amount > 0), payment_mode text not null check (payment_mode in ('Cash','UPI','Card','Split','Other')),
  reference text, created_at timestamptz not null default now()
);
create index if not exists payments_sale_id_idx on public.payments (sale_id);

create table if not exists public.shop_members (
  user_id uuid primary key references auth.users(id) on delete cascade, created_at timestamptz not null default now()
);
alter table public.customers enable row level security;
alter table public.suppliers enable row level security;
alter table public.products enable row level security;
alter table public.purchases enable row level security;
alter table public.sales enable row level security;
alter table public.payments enable row level security;
alter table public.shop_members enable row level security;

-- No anonymous access. Add the authorized operator's auth.users UUID to shop_members.
do $$
declare t text;
begin
  foreach t in array array['customers','suppliers','products','purchases','sales','payments'] loop
    execute format('drop policy if exists "shop members manage %1$s" on public.%1$I', t);
    execute format('create policy "shop members manage %1$s" on public.%1$I for all to authenticated using (exists (select 1 from public.shop_members where user_id = auth.uid())) with check (exists (select 1 from public.shop_members where user_id = auth.uid()))', t);
  end loop;
end $$;
drop policy if exists "members read own membership" on public.shop_members;
create policy "members read own membership" on public.shop_members for select to authenticated using (user_id = auth.uid());

create or replace function public.record_sale(p_sale jsonb)
returns public.sales language plpgsql security invoker set search_path = public
as $$
declare result public.sales; line jsonb; product_row public.products;
begin
  insert into public.sales(invoice_no, customer_name, customer_phone, subtotal, discount, tax, total, payment_mode, items)
  values (p_sale->>'invoice_no', coalesce(p_sale->>'customer_name','Walk-in Customer'), p_sale->>'customer_phone',
    coalesce((p_sale->>'subtotal')::numeric,0), coalesce((p_sale->>'discount')::numeric,0), coalesce((p_sale->>'tax')::numeric,0),
    coalesce((p_sale->>'total')::numeric,0), coalesce(p_sale->>'payment_mode','Cash'), coalesce(p_sale->'items','[]'::jsonb))
  returning * into result;
  for line in select value from jsonb_array_elements(coalesce(p_sale->'items','[]'::jsonb)) loop
    if line ? 'product_id' then
      select * into product_row from public.products where id = (line->>'product_id')::uuid for update;
      if not found or product_row.stock_qty < coalesce((line->>'qty')::integer,1) then raise exception 'Insufficient stock for product %', line->>'name'; end if;
      update public.products set stock_qty = stock_qty - coalesce((line->>'qty')::integer,1), updated_at = now() where id = product_row.id;
    end if;
  end loop;
  return result;
end $$;

create or replace function public.record_purchase(p_purchase jsonb)
returns public.purchases language plpgsql security invoker set search_path = public
as $$
declare result public.purchases; line jsonb; new_product_id uuid;
begin
  insert into public.purchases(supplier_name, total, items)
  values (coalesce(p_purchase->>'supplier_name',''), coalesce((p_purchase->>'total')::numeric,0), coalesce(p_purchase->'items','[]'::jsonb)) returning * into result;
  for line in select value from jsonb_array_elements(coalesce(p_purchase->'items','[]'::jsonb)) loop
    if line ? 'product_id' then
      update public.products set stock_qty = stock_qty + coalesce((line->>'qty')::integer,1), updated_at = now() where id = (line->>'product_id')::uuid;
    else
      insert into public.products(name,category,purity,gross_weight,net_weight,stock_qty,purchase_price,sale_price)
      values (coalesce(line->>'name','Jewellery'),coalesce(line->>'category','Gold'),coalesce(line->>'purity',''),
        coalesce((line->>'gross_weight')::numeric,0),coalesce((line->>'net_weight')::numeric,0),coalesce((line->>'qty')::integer,1),
        coalesce((line->>'purchase_price')::numeric,0),coalesce((line->>'sale_price')::numeric,0)) returning id into new_product_id;
    end if;
  end loop;
  return result;
end $$;

grant usage on schema public to authenticated;
grant select,insert,update,delete on public.customers,public.suppliers,public.products,public.purchases,public.sales,public.payments to authenticated;
grant select on public.shop_members to authenticated;
grant execute on function public.record_sale(jsonb),public.record_purchase(jsonb) to authenticated;
