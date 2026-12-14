-- Copied from K3's live Supabase database (tables, rules, triggers, admin functions that move or record money).
create sequence k3_deal_events_id_seq; create sequence k3_deals_id_seq; create sequence k3_fund_events_id_seq; create sequence k3_funds_id_seq;
create sequence k3_ledger_id_seq; create sequence k3_loan_payments_id_seq; create sequence k3_loans_id_seq; create sequence k3_scenario_id_seq; create sequence k3_global_seat_seq;
CREATE TABLE app_secrets (k text NOT NULL primary key, v text);
CREATE TABLE k3_users (phone text NOT NULL primary key, code text NOT NULL, joined boolean DEFAULT false NOT NULL, created_at timestamptz DEFAULT now() NOT NULL, tier text DEFAULT 'member' NOT NULL, verified_at timestamptz, seat integer unique);
CREATE TABLE k3_sessions (token text NOT NULL primary key, phone text NOT NULL references k3_users(phone) on delete cascade, created_at timestamptz DEFAULT now() NOT NULL);
CREATE TABLE k3_messages (id bigint GENERATED ALWAYS AS IDENTITY primary key, phone text NOT NULL references k3_users(phone) on delete cascade, from_k3 boolean NOT NULL, kind text DEFAULT 'text' NOT NULL, body text NOT NULL, seen boolean DEFAULT false NOT NULL, created_at timestamptz DEFAULT now() NOT NULL);
CREATE TABLE k3_payments (id text NOT NULL primary key, phone text NOT NULL, amount numeric DEFAULT 1 NOT NULL, status text DEFAULT 'waiting' NOT NULL, receipt text unique, code text unique, product text DEFAULT 'join' NOT NULL, expires_at timestamptz, reason text, created_at timestamptz DEFAULT now() NOT NULL, done_at timestamptz, invite text, seat text, deal text);
CREATE TABLE k3_deals (id bigint DEFAULT nextval('k3_deals_id_seq') primary key, code text NOT NULL unique, buyer text NOT NULL, worker_phone text NOT NULL, worker_name text NOT NULL, worker_token text NOT NULL, what text NOT NULL, due text, price numeric NOT NULL check (price between 50 and 50000), fee_pct numeric DEFAULT 2 NOT NULL, status text DEFAULT 'agreed' NOT NULL check (status in ('agreed','paid','done','approved','paid_out','disputed')), pay_ref text, payout_ref text, created_at timestamptz DEFAULT now(), paid_at timestamptz, done_at timestamptz, approved_at timestamptz, paid_out_at timestamptz, send_fee integer DEFAULT 0 NOT NULL check (send_fee between 0 and 200));
CREATE TABLE k3_deal_events (id bigint DEFAULT nextval('k3_deal_events_id_seq') primary key, deal text NOT NULL, kind text NOT NULL, note text, at timestamptz DEFAULT now());
CREATE TABLE k3_loans (id bigint DEFAULT nextval('k3_loans_id_seq') primary key, phone text NOT NULL, name text NOT NULL, kind text DEFAULT 'earner_fee' NOT NULL, amount numeric NOT NULL check (amount>0), months integer DEFAULT 5 NOT NULL check (months between 1 and 24), started_at date DEFAULT CURRENT_DATE NOT NULL, note text, created_at timestamptz DEFAULT now() NOT NULL);
CREATE TABLE k3_loan_payments (id bigint DEFAULT nextval('k3_loan_payments_id_seq') primary key, loan_id bigint NOT NULL references k3_loans(id), amount numeric NOT NULL check (amount>0), ref text, paid_at timestamptz DEFAULT now() NOT NULL);
CREATE TABLE k3_loan_voids (loan_id bigint NOT NULL primary key references k3_loans(id), reason text NOT NULL, voided_at timestamptz DEFAULT now());
CREATE TABLE k3_funds (id bigint DEFAULT nextval('k3_funds_id_seq') primary key, code text NOT NULL unique, name text NOT NULL, phone text, what text NOT NULL, result text NOT NULL, cup integer DEFAULT 1 NOT NULL check (cup between 1 and 3), status text DEFAULT 'open' NOT NULL check (status in ('open','delivered','missed')), created_at timestamptz DEFAULT now());
CREATE TABLE k3_fund_events (id bigint DEFAULT nextval('k3_fund_events_id_seq') primary key, fund_id bigint NOT NULL references k3_funds(id), kind text NOT NULL check (kind in ('given','delivered','missed')), cup integer NOT NULL, amount numeric, ref text, note text, at timestamptz DEFAULT now());
CREATE TABLE k3_pledges (id text NOT NULL primary key, from_party text NOT NULL, amount numeric NOT NULL check (amount>0), currency text DEFAULT 'USD' NOT NULL, conditions text NOT NULL, status text DEFAULT 'proposed' NOT NULL check (status in ('proposed','signed','funded','withdrawn')), signed_at timestamptz, created_at timestamptz DEFAULT now());
CREATE TABLE k3_chamas (id text NOT NULL primary key, owner text NOT NULL references k3_users(phone), name text NOT NULL, purpose text, contribution integer, frequency text, created_at timestamptz DEFAULT now() NOT NULL, category text, verify text, photo boolean DEFAULT false, status text DEFAULT 'open', certified_by text, certified_at timestamptz);
CREATE TABLE k3_chama_members (chama_id text NOT NULL references k3_chamas(id) on delete cascade, phone text NOT NULL, name text, role text DEFAULT 'member' NOT NULL, status text DEFAULT 'invited' NOT NULL, invited_at timestamptz DEFAULT now() NOT NULL, joined_at timestamptz, paid_until timestamptz, primary key (chama_id, phone));
CREATE TABLE k3_contracts (id text NOT NULL primary key, chama_id text references k3_chamas(id), buyer text NOT NULL, seller text, what text NOT NULL, amount integer NOT NULL check (amount>=0), status text DEFAULT 'drafted' NOT NULL check (status in ('drafted','agreed','paid','approved','dispatched','done','released','reversed')), certified_by text, certified_at timestamptz, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
CREATE TABLE k3_ledger (id bigint DEFAULT nextval('k3_ledger_id_seq') primary key, contract_id text references k3_contracts(id), kind text NOT NULL check (kind in ('received','held','sent','fee','vat','reversed')), amount numeric NOT NULL, ref text, at timestamptz DEFAULT now());
CREATE TABLE k3_seats (code text NOT NULL primary key, product text NOT NULL, price numeric NOT NULL check (price>0), per text DEFAULT 'month' NOT NULL, status text DEFAULT 'open' NOT NULL check (status in ('open','issued','paid','void')), issued_to text, issued_at timestamptz, pay_ref text, paid_at timestamptz, batch text DEFAULT 'q1-2027' NOT NULL);

create function _is_admin(secret text) returns boolean language sql stable as $$ select exists(select 1 from app_secrets where k='admin' and lower(trim(v))=lower(trim(secret))); $$;
create function k3_ledger_append_only() returns trigger language plpgsql as $$ begin raise exception 'The ledger only accepts new rows'; end $$;
create function _k3_no_change() returns trigger language plpgsql as $$ begin raise exception 'records are append-only'; end $$;
create function _k3_fund_events_locked() returns trigger language plpgsql as $$ begin raise exception 'Funding records are final: they cannot be edited or deleted.'; end $$;
create function _k3_loan_voids_locked() returns trigger language plpgsql as $$ begin raise exception 'Voids are final: they cannot be edited or deleted.'; end $$;
create function _k3_deal_events_locked() returns trigger language plpgsql as $$ begin raise exception 'Deal records are final.'; end $$;
create function k3_assign_seat() returns trigger language plpgsql as $$ begin if new.tier = 'global' and new.seat is null then new.seat := nextval('k3_global_seat_seq'); end if; return new; end $$;
create function k3_green_tick_only() returns trigger language plpgsql as $$
begin
  if new.certified_by is not null and new.certified_by <> '254759610468' then raise exception 'Only the K3nyan''s green tick can certify'; end if;
  if new.certified_by is not null and (old is null or old.certified_by is distinct from new.certified_by) then new.certified_at := now(); end if;
  return new;
end $$;
create function _k3_cap_by_hand() returns trigger language plpgsql as $$
declare total numeric;
begin
  if new.id like 'wire\_%' then
    select coalesce(sum(amount),0) into total from k3_payments where id like 'wire\_%';
    if total + new.amount > 2000000 then raise exception 'Cap reached: unverified money typed by hand can''t go past 2,000,000 in total (now %).', total; end if;
  end if;
  return new;
end $$;
create function _k3_deal_paid() returns trigger language plpgsql as $$
begin
  if new.product='deal' and new.deal is not null and new.status='paid' and coalesce(old.status,'')<>'paid' then
    update k3_deals set status='paid', pay_ref=new.id, paid_at=now() where code=new.deal and status='agreed' and new.amount>=price+send_fee;
    if found then insert into k3_deal_events(deal,kind,note) values (new.deal,'paid','M-Pesa confirmed · '||coalesce(new.receipt,new.id)); end if;
  end if;
  return new;
end $$;
create function admin_loan_pay(secret text, p_loan bigint, p_amount numeric, p_ref text) returns void language plpgsql as $$
declare owed numeric; paid numeric;
begin
  if not _is_admin(secret) then raise exception 'unauthorized'; end if;
  if exists(select 1 from k3_loan_voids where loan_id=p_loan) then raise exception 'This loan is voided.'; end if;
  if coalesce(trim(p_ref),'') !~* '^[A-Z0-9]{8,12}$' then raise exception 'Add the M-Pesa code of the repayment (like ULEAX688O1).'; end if;
  if exists(select 1 from k3_loan_payments where upper(ref)=upper(trim(p_ref))) then raise exception 'That M-Pesa code is already recorded.'; end if;
  select amount into owed from k3_loans where id=p_loan;
  select coalesce(sum(amount),0) into paid from k3_loan_payments where loan_id=p_loan;
  if owed is null then raise exception 'No such loan.'; end if;
  if p_amount <= 0 or paid + p_amount > owed then raise exception 'That is more than is still owed (KSh %).', owed - paid; end if;
  insert into k3_loan_payments(loan_id,amount,ref) values (p_loan,p_amount,upper(trim(p_ref)));
end $$;
create function admin_fund_add(secret text, p_name text, p_phone text, p_what text, p_result text, p_amount numeric, p_ref text) returns text language plpgsql as $$
declare i bigint; c text;
begin
  if not _is_admin(secret) then raise exception 'unauthorized'; end if;
  if p_amount is null or p_amount<=0 then raise exception 'Add the amount.'; end if;
  if coalesce(trim(p_ref),'') !~* '^[A-Z0-9]{8,12}$' then raise exception 'Add the M-Pesa code of the money you sent.'; end if;
  c:='F-'||upper(substr(md5(random()::text||clock_timestamp()::text),1,6));
  insert into k3_funds(code,name,phone,what,result) values (c,trim(p_name),nullif(trim(p_phone),''),trim(p_what),trim(p_result)) returning id into i;
  insert into k3_fund_events(fund_id,kind,cup,amount,ref) values (i,'given',1,p_amount,upper(trim(p_ref)));
  return c;
end $$;
create function admin_fund_result(secret text, p_id bigint, p_delivered boolean, p_note text) returns void language plpgsql as $$
declare f k3_funds;
begin
  if not _is_admin(secret) then raise exception 'unauthorized'; end if;
  select * into f from k3_funds where id=p_id; if f.id is null then raise exception 'No such project.'; end if;
  if f.status<>'open' then raise exception 'This cup already has its result.'; end if;
  insert into k3_fund_events(fund_id,kind,cup,note) values (p_id, case when p_delivered then 'delivered' else 'missed' end, f.cup, nullif(trim(p_note),''));
  update k3_funds set status=case when p_delivered then 'delivered' else 'missed' end where id=p_id;
end $$;
create function admin_fund_give(secret text, p_id bigint, p_amount numeric, p_ref text, p_result text) returns void language plpgsql as $$
declare f k3_funds; nc int;
begin
  if not _is_admin(secret) then raise exception 'unauthorized'; end if;
  select * into f from k3_funds where id=p_id; if f.id is null then raise exception 'No such project.'; end if;
  if f.status='open' then raise exception 'Wait for the result of this cup first.'; end if;
  if p_amount is null or p_amount<=0 then raise exception 'Add the amount.'; end if;
  if coalesce(trim(p_ref),'') !~* '^[A-Z0-9]{8,12}$' then raise exception 'Add the M-Pesa code of the money you sent.'; end if;
  nc:=case when f.status='delivered' then least(f.cup+1,3) else f.cup end;
  update k3_funds set cup=nc, status='open', result=trim(p_result) where id=p_id;
  insert into k3_fund_events(fund_id,kind,cup,amount,ref) values (p_id,'given',nc,p_amount,upper(trim(p_ref)));
end $$;
create function admin_deal_payout(secret text, p_id bigint, p_ref text) returns void language plpgsql as $$
declare d k3_deals;
begin
  if not _is_admin(secret) then raise exception 'unauthorized'; end if;
  select * into d from k3_deals where id=p_id; if d.id is null then raise exception 'No such deal.'; end if;
  if d.status<>'approved' then raise exception 'Only an approved deal can be paid out.'; end if;
  if coalesce(trim(p_ref),'') !~* '^[A-Z0-9]{8,12}$' then raise exception 'Add the M-Pesa code of the payout you sent.'; end if;
  update k3_deals set status='paid_out', payout_ref=upper(trim(p_ref)), paid_out_at=now() where id=p_id;
  insert into k3_deal_events(deal,kind,note) values (d.code,'paid_out','Sent by hand · '||upper(trim(p_ref)));
end $$;

CREATE TRIGGER k3_users_seat BEFORE INSERT OR UPDATE OF tier ON k3_users FOR EACH ROW EXECUTE FUNCTION k3_assign_seat();
CREATE TRIGGER k3_chamas_green_tick BEFORE INSERT OR UPDATE ON k3_chamas FOR EACH ROW EXECUTE FUNCTION k3_green_tick_only();
CREATE TRIGGER k3_contracts_green_tick BEFORE INSERT OR UPDATE ON k3_contracts FOR EACH ROW EXECUTE FUNCTION k3_green_tick_only();
CREATE TRIGGER k3_ledger_no_edit BEFORE DELETE OR UPDATE ON k3_ledger FOR EACH ROW EXECUTE FUNCTION k3_ledger_append_only();
CREATE TRIGGER k3_loans_lock BEFORE DELETE OR UPDATE ON k3_loans FOR EACH ROW EXECUTE FUNCTION _k3_no_change();
CREATE TRIGGER k3_loan_pay_lock BEFORE DELETE OR UPDATE ON k3_loan_payments FOR EACH ROW EXECUTE FUNCTION _k3_no_change();
CREATE TRIGGER k3_cap_by_hand BEFORE INSERT ON k3_payments FOR EACH ROW EXECUTE FUNCTION _k3_cap_by_hand();
CREATE TRIGGER k3_loan_voids_locked BEFORE DELETE OR UPDATE ON k3_loan_voids FOR EACH ROW EXECUTE FUNCTION _k3_loan_voids_locked();
CREATE TRIGGER k3_fund_events_locked BEFORE DELETE OR UPDATE ON k3_fund_events FOR EACH ROW EXECUTE FUNCTION _k3_fund_events_locked();
CREATE TRIGGER k3_deal_events_locked BEFORE DELETE OR UPDATE ON k3_deal_events FOR EACH ROW EXECUTE FUNCTION _k3_deal_events_locked();
CREATE TRIGGER k3_deal_paid AFTER UPDATE ON k3_payments FOR EACH ROW EXECUTE FUNCTION _k3_deal_paid();
insert into app_secrets values ('admin','test-pass');
