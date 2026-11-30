-- Atomic checkout, payment, line item, product image/barcode and customer GST support.
alter table public.customers add column if not exists gst_number text;
alter table public.products add column if not exists image_url text;
alter table public.products add column if not exists barcode text;
alter table public.products add column if not exists making_charge numeric(14,2) not null default 0 check (making_charge >= 0);
alter table public.products add column if not exists wastage numeric(14,2) not null default 0 check (wastage >= 0);
alter table public.sales add column if not exists received_amount numeric(14,2) not null default 0 check (received_amount >= 0);

create table if not exists public.invoice_items (
  id uuid primary key default gen_random_uuid(), sale_id uuid not null references public.sales(id) on delete cascade,
  product_id uuid references public.products(id) on delete set null, product_name text not null,
  category text not null default '', purity text not null default '', gross_weight numeric(12,3) not null default 0,
  net_weight numeric(12,3) not null default 0, rate numeric(14,2) not null default 0,
  quantity integer not null check(quantity > 0), making_charge numeric(14,2) not null default 0,
  wastage numeric(14,2) not null default 0, line_total numeric(14,2) not null check(line_total >= 0),
  created_at timestamptz not null default now()
);
create index if not exists invoice_items_sale_id_idx on public.invoice_items(sale_id);
alter table public.invoice_items enable row level security;
drop policy if exists "shop members manage invoice_items" on public.invoice_items;
create policy "shop members manage invoice_items" on public.invoice_items for all to authenticated
using (exists(select 1 from public.shop_members where user_id=auth.uid()))
with check (exists(select 1 from public.shop_members where user_id=auth.uid()));
grant select,insert,update,delete on public.invoice_items to authenticated;

create or replace function public.record_sale(p_sale jsonb)
returns public.sales language plpgsql security invoker set search_path=public
as $$
declare result public.sales; line jsonb; locked_product public.products; qty integer; received numeric;
begin
  if exists(select 1 from public.sales where invoice_no=p_sale->>'invoice_no') then
    raise exception 'Invoice number already exists';
  end if;
  received := round(least(coalesce((p_sale->>'received_amount')::numeric,0),coalesce((p_sale->>'total')::numeric,0)),2);
  insert into public.sales(invoice_no,customer_id,customer_name,customer_phone,subtotal,discount,tax,total,payment_mode,received_amount,items)
  values(p_sale->>'invoice_no',nullif(p_sale->>'customer_id','')::uuid,coalesce(p_sale->>'customer_name','Walk-in Customer'),p_sale->>'customer_phone',
    coalesce((p_sale->>'subtotal')::numeric,0),coalesce((p_sale->>'discount')::numeric,0),coalesce((p_sale->>'tax')::numeric,0),
    coalesce((p_sale->>'total')::numeric,0),coalesce(p_sale->>'payment_mode','Cash'),received,coalesce(p_sale->'items','[]'::jsonb)) returning * into result;
  for line in select value from jsonb_array_elements(coalesce(p_sale->'items','[]'::jsonb)) loop
    qty := coalesce((line->>'qty')::integer,1);
    if qty < 1 then raise exception 'Quantity must be positive'; end if;
    select * into locked_product from public.products where id=(line->>'product_id')::uuid for update;
    if not found or locked_product.stock_qty < qty then raise exception 'Insufficient stock for %',line->>'name'; end if;
    update public.products set stock_qty=stock_qty-qty,updated_at=now() where id=locked_product.id;
    insert into public.invoice_items(sale_id,product_id,product_name,category,purity,gross_weight,net_weight,rate,quantity,making_charge,wastage,line_total)
    values(result.id,locked_product.id,coalesce(line->>'name',locked_product.name),coalesce(line->>'category',locked_product.category),coalesce(line->>'purity',locked_product.purity),
      coalesce((line->>'gross_weight')::numeric,locked_product.gross_weight),coalesce((line->>'net_weight')::numeric,locked_product.net_weight),coalesce((line->>'rate')::numeric,0),qty,
      coalesce((line->>'making')::numeric,0),coalesce((line->>'wastage')::numeric,0),coalesce((line->>'rate')::numeric,0)*coalesce((line->>'net_weight')::numeric,0)*qty+coalesce((line->>'making')::numeric,0)*qty+coalesce((line->>'wastage')::numeric,0)*qty);
  end loop;
  if received > 0 then
    insert into public.payments(sale_id,amount,payment_mode) values(result.id,received,coalesce(p_sale->>'payment_mode','Cash'));
  end if;
  if result.customer_id is not null then
    update public.customers set outstanding=greatest(0,outstanding+(result.total-received)) where id=result.customer_id;
  end if;
  return result;
end $$;
grant execute on function public.record_sale(jsonb) to authenticated;
