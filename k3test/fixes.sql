-- K3 collision fixes. Each one closes a gap the collision tests found.

-- 1 · Hand-typed money cap: two grants at the same instant both saw room under 2,000,000.
--     Now they queue: one checks and inserts, then the next.
create or replace function _k3_cap_by_hand() returns trigger language plpgsql as $$
declare total numeric;
begin
  if new.id like 'wire\_%' then
    perform pg_advisory_xact_lock(hashtext('k3_cap_by_hand'));
    select coalesce(sum(amount),0) into total from k3_payments where id like 'wire\_%';
    if total + new.amount > 2000000 then
      raise exception 'Cap reached: unverified money typed by hand can''t go past 2,000,000 in total (now %).', total;
    end if;
  end if;
  return new;
end $$;

-- 2 · Loan repayments: ten typed at once all saw the same "still owed", and one M-Pesa code could land twice.
--     Now repayments on one loan queue behind each other, and an M-Pesa code can only ever be recorded once.
create or replace function admin_loan_pay(secret text, p_loan bigint, p_amount numeric, p_ref text) returns void language plpgsql security definer set search_path to 'public' as $$
declare owed numeric; paid numeric;
begin
  if not _is_admin(secret) then raise exception 'unauthorized'; end if;
  select amount into owed from k3_loans where id=p_loan for share;  -- loans can't be edited, so share is enough to hold the row
  perform pg_advisory_xact_lock(hashtext('k3_loan_pay'), p_loan::int);
  if owed is null then raise exception 'No such loan.'; end if;
  if exists(select 1 from k3_loan_voids where loan_id=p_loan) then raise exception 'This loan is voided.'; end if;
  if coalesce(trim(p_ref),'') !~* '^[A-Z0-9]{8,12}$' then raise exception 'Add the M-Pesa code of the repayment (like ULEAX688O1).'; end if;
  if exists(select 1 from k3_loan_payments where upper(ref)=upper(trim(p_ref))) then raise exception 'That M-Pesa code is already recorded.'; end if;
  select coalesce(sum(amount),0) into paid from k3_loan_payments where loan_id=p_loan;
  if p_amount <= 0 or paid + p_amount > owed then raise exception 'That is more than is still owed (KSh %).', owed - paid; end if;
  insert into k3_loan_payments(loan_id,amount,ref) values (p_loan,p_amount,upper(trim(p_ref)));
end $$;
create unique index if not exists k3_loan_payments_ref_once on k3_loan_payments (upper(ref)) where ref is not null;

-- 3 · Deal payouts: two payouts at once both saw "approved". Now only one can move it to paid out,
--     and a payout M-Pesa code can only be used once across all deals.
create or replace function admin_deal_payout(secret text, p_id bigint, p_ref text) returns void language plpgsql security definer set search_path to 'public' as $$
declare d k3_deals;
begin
  if not _is_admin(secret) then raise exception 'unauthorized'; end if;
  if coalesce(trim(p_ref),'') !~* '^[A-Z0-9]{8,12}$' then raise exception 'Add the M-Pesa code of the payout you sent.'; end if;
  update k3_deals set status='paid_out', payout_ref=upper(trim(p_ref)), paid_out_at=now() where id=p_id and status='approved' returning * into d;
  if d.id is null then
    if not exists(select 1 from k3_deals where id=p_id) then raise exception 'No such deal.'; end if;
    raise exception 'Only an approved deal can be paid out (it may already be paid out).';
  end if;
  insert into k3_deal_events(deal,kind,note) values (d.code,'paid_out','Sent by hand · '||upper(trim(p_ref)));
end $$;
create unique index if not exists k3_deals_payout_ref_once on k3_deals (payout_ref) where payout_ref is not null;

-- 4 · Funded projects: two results typed at once were both written. Now the project row is held while one is written.
create or replace function admin_fund_result(secret text, p_id bigint, p_delivered boolean, p_note text) returns void language plpgsql security definer set search_path to 'public' as $$
declare f k3_funds;
begin
  if not _is_admin(secret) then raise exception 'unauthorized'; end if;
  select * into f from k3_funds where id=p_id for update; if f.id is null then raise exception 'No such project.'; end if;
  if f.status<>'open' then raise exception 'This cup already has its result.'; end if;
  insert into k3_fund_events(fund_id,kind,cup,note) values (p_id, case when p_delivered then 'delivered' else 'missed' end, f.cup, nullif(trim(p_note),''));
  update k3_funds set status=case when p_delivered then 'delivered' else 'missed' end where id=p_id;
end $$;
create or replace function admin_fund_give(secret text, p_id bigint, p_amount numeric, p_ref text, p_result text) returns void language plpgsql security definer set search_path to 'public' as $$
declare f k3_funds; nc int;
begin
  if not _is_admin(secret) then raise exception 'unauthorized'; end if;
  select * into f from k3_funds where id=p_id for update; if f.id is null then raise exception 'No such project.'; end if;
  if f.status='open' then raise exception 'Wait for the result of this cup first.'; end if;
  if p_amount is null or p_amount<=0 then raise exception 'Add the amount.'; end if;
  if coalesce(trim(p_ref),'') !~* '^[A-Z0-9]{8,12}$' then raise exception 'Add the M-Pesa code of the money you sent.'; end if;
  if length(coalesce(trim(p_result),''))<3 then raise exception 'Add the result they promise this time.'; end if;
  nc:=case when f.status='delivered' then least(f.cup+1,3) else f.cup end;
  update k3_funds set cup=nc, status='open', result=trim(p_result) where id=p_id;
  insert into k3_fund_events(fund_id,kind,cup,amount,ref) values (p_id,'given',nc,p_amount,upper(trim(p_ref)));
end $$;

-- 5 · A buyer who pays less than the deal: money arrived, the deal stayed "agreed", and nobody was told.
--     Now the deal records it, so Volt shows it and the money can be refunded or topped up.
create or replace function _k3_deal_paid() returns trigger language plpgsql security definer set search_path to 'public' as $$
declare need numeric;
begin
  if new.product='deal' and new.deal is not null and new.status='paid' and coalesce(old.status,'')<>'paid' then
    update k3_deals set status='paid', pay_ref=new.id, paid_at=now() where code=new.deal and status='agreed' and new.amount>=price+send_fee;
    if found then
      insert into k3_deal_events(deal,kind,note) values (new.deal,'paid','M-Pesa confirmed · '||coalesce(new.receipt,new.id));
    else
      select price+send_fee into need from k3_deals where code=new.deal and status='agreed';
      if need is not null then
        insert into k3_deal_events(deal,kind,note) values (new.deal,'underpaid','KSh '||new.amount||' arrived, KSh '||need||' needed · '||coalesce(new.receipt,new.id)||' · refund or top up');
      end if;
    end if;
  end if;
  return new;
end $$;

-- 6 · Same person, two join payments confirmed at once: the second sent a "Your K3 key" message with a key
--     that doesn't open the account. Now a key message is only kept if it carries the account's real key.
create or replace function _k3_key_message_true() returns trigger language plpgsql as $$
declare real text;
begin
  if new.kind = 'key' then
    select code into real from k3_users where phone = new.phone;
    if real is not null and position(real in new.body) = 0 then return null; end if;
  end if;
  return new;
end $$;
drop trigger if exists k3_key_message_true on k3_messages;
create trigger k3_key_message_true before insert on k3_messages for each row execute function _k3_key_message_true();

-- 7 · A payment confirmed more than 3 minutes after it started: a second check could take back a claim
--     that was still being worked on. Now a claim is only taken back after it has itself sat 3 minutes.
alter table k3_payments add column if not exists claimed_at timestamptz;
create or replace function _k3_claim_guard() returns trigger language plpgsql as $$
begin
  if new.status = 'settling' and old.status is distinct from 'settling' then new.claimed_at := now(); end if;
  if old.status = 'settling' and new.status = 'waiting' and old.claimed_at > now() - interval '3 minutes' then return null; end if;
  return new;
end $$;
drop trigger if exists k3_claim_guard on k3_payments;
create trigger k3_claim_guard before update on k3_payments for each row execute function _k3_claim_guard();
