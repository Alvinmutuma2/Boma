create table if not exists k3_app_products (
  id text primary key check (id ~ '^ap_[a-z0-9]{8}$'),
  owner text not null references k3_users(phone),
  app text not null, name text not null,
  price integer not null check (price between 10 and 50000),
  next_url text, active boolean not null default true, created_at timestamptz not null default now());
create or replace function _k3_app_price_guard() returns trigger language plpgsql as $$
declare need int;
begin
  if new.product like 'app:%' and new.status = 'paid' and old.status is distinct from 'paid' then
    select price into need from k3_app_products where id = substr(new.product, 5);
    if need is null or new.amount < need then new.status := 'failed'; new.reason := 'Paid less than the price'; end if;
  end if;
  return new;
end $$;
drop trigger if exists k3_app_price_guard on k3_payments;
create trigger k3_app_price_guard before update on k3_payments for each row execute function _k3_app_price_guard();
