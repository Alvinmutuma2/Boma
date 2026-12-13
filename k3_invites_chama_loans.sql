-- Run once, together. Invites (who brought whom), chama seats with a paid-until date, and earner loans written by hand.
create table if not exists k3_invites(
  id text primary key, inviter text not null, name text, contact text,
  status text not null default 'sent' check (status in ('sent','opened','asked','joined')),
  invitee text, asked_name text, created_at timestamptz not null default now(), opened_at timestamptz, joined_at timestamptz);
create index if not exists k3_invites_inviter on k3_invites(inviter);
alter table k3_invites enable row level security;
alter table k3_payments add column if not exists invite text;
alter table k3_chama_members add column if not exists paid_until timestamptz;

create table if not exists k3_loans(
  id bigserial primary key, phone text not null, name text not null, kind text not null default 'earner_fee',
  amount numeric not null check (amount > 0), months int not null default 5 check (months between 1 and 24),
  started_at date not null default current_date, note text, created_at timestamptz not null default now());
create table if not exists k3_loan_payments(
  id bigserial primary key, loan_id bigint not null references k3_loans(id),
  amount numeric not null check (amount > 0), ref text, paid_at timestamptz not null default now());
alter table k3_loans enable row level security;
alter table k3_loan_payments enable row level security;
create or replace function _k3_no_change() returns trigger language plpgsql as $$ begin raise exception 'records are append-only'; end $$;
drop trigger if exists k3_loans_lock on k3_loans;
create trigger k3_loans_lock before update or delete on k3_loans for each row execute function _k3_no_change();
drop trigger if exists k3_loan_pay_lock on k3_loan_payments;
create trigger k3_loan_pay_lock before update or delete on k3_loan_payments for each row execute function _k3_no_change();
create or replace function admin_loans(secret text) returns json language plpgsql security definer set search_path=public as $$
begin
  if not _is_admin(secret) then raise exception 'unauthorized'; end if;
  return coalesce((select json_agg(x order by x.created_at desc) from (
    select l.*, coalesce((select sum(p.amount) from k3_loan_payments p where p.loan_id=l.id),0) as repaid,
      coalesce((select json_agg(p order by p.paid_at) from k3_loan_payments p where p.loan_id=l.id),'[]'::json) as pays
    from k3_loans l) x),'[]'::json);
end $$;
create or replace function admin_loan_add(secret text, p_phone text, p_name text, p_amount numeric, p_months int, p_note text) returns bigint language plpgsql security definer set search_path=public as $$
declare i bigint;
begin
  if not _is_admin(secret) then raise exception 'unauthorized'; end if;
  insert into k3_loans(phone,name,amount,months,note) values (trim(p_phone),trim(p_name),p_amount,coalesce(p_months,5),nullif(trim(p_note),'')) returning id into i;
  return i;
end $$;
create or replace function admin_loan_pay(secret text, p_loan bigint, p_amount numeric, p_ref text) returns void language plpgsql security definer set search_path=public as $$
begin
  if not _is_admin(secret) then raise exception 'unauthorized'; end if;
  insert into k3_loan_payments(loan_id,amount,ref) values (p_loan,p_amount,nullif(trim(p_ref),''));
end $$;
revoke all on function admin_loans(text), admin_loan_add(text,text,text,numeric,int,text), admin_loan_pay(text,bigint,numeric,text) from public;
grant execute on function admin_loans(text), admin_loan_add(text,text,text,numeric,int,text), admin_loan_pay(text,bigint,numeric,text) to anon;

-- Private 1-to-1 chats: public keys and scrambled messages only. Nobody can read them without the phones' keys.
create table if not exists k3_dm_keys(phone text primary key, pub jsonb not null, updated_at timestamptz not null default now());
create table if not exists k3_dm(id bigserial primary key, sender text not null, recipient text not null, iv text not null, ct text not null, at timestamptz not null default now());
create index if not exists k3_dm_to on k3_dm(recipient, id);
create index if not exists k3_dm_from on k3_dm(sender, id);
alter table k3_dm_keys enable row level security;
alter table k3_dm enable row level security;
