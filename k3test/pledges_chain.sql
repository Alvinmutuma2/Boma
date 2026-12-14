-- Pledge milestones and the proof chain.
-- A pledge is a promise. It turns into money one milestone at a time, and only a payment that
-- really arrived (confirmed by M-Pesa or card, never typed by hand) can unlock a milestone.
-- Every confirmed money event is written into a chain of hashes, so anyone can prove nothing was changed.
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;

-- ---------- the proof chain ----------
create table if not exists k3_chain (
  seq bigint generated always as identity primary key,
  at timestamptz not null default now(),
  kind text not null,          -- payment · deal · fund · loan · milestone
  ref text not null,           -- the record it proves
  amount numeric,
  prev_hash text not null,
  hash text not null unique
);
alter table k3_chain enable row level security;
create or replace function _k3_chain_locked() returns trigger language plpgsql as $$ begin raise exception 'The proof chain only grows: nothing in it can be changed or removed.'; end $$;
drop trigger if exists k3_chain_locked on k3_chain;
create trigger k3_chain_locked before update or delete on k3_chain for each row execute function _k3_chain_locked();

-- what each link's hash is made of: the link before it, and this event
create or replace function _k3_link_hash(prev text, k text, r text, a numeric, t timestamptz) returns text language sql immutable as $$
  select encode(extensions.digest(prev || '|' || k || '|' || r || '|' || coalesce(a::text, '') || '|' || to_char(t at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'), 'sha256'), 'hex');
$$;
create or replace function k3_chain_add(p_kind text, p_ref text, p_amount numeric) returns bigint language plpgsql security definer set search_path to 'public' as $$
declare prev text; t timestamptz := clock_timestamp(); s bigint;
begin
  perform pg_advisory_xact_lock(hashtext('k3_chain'));            -- one link at a time, so the chain never forks
  select hash into prev from k3_chain order by seq desc limit 1;
  prev := coalesce(prev, repeat('0', 64));
  insert into k3_chain(at, kind, ref, amount, prev_hash, hash) values (t, p_kind, p_ref, p_amount, prev, _k3_link_hash(prev, p_kind, p_ref, p_amount, t)) returning seq into s;
  return s;
end $$;
revoke all on function k3_chain_add(text, text, numeric) from public;

-- walk the whole chain and recompute every hash: anyone can run this and get the same answer
create or replace function k3_chain_verify() returns json language plpgsql stable security definer set search_path to 'public' as $$
declare r record; prev text := repeat('0', 64); n bigint := 0;
begin
  for r in select * from k3_chain order by seq loop
    if r.prev_hash <> prev or r.hash <> _k3_link_hash(r.prev_hash, r.kind, r.ref, r.amount, r.at) then
      return json_build_object('ok', false, 'checked', n, 'broken_at', r.seq);
    end if;
    prev := r.hash; n := n + 1;
  end loop;
  return json_build_object('ok', true, 'checked', n, 'head', prev);
end $$;

-- confirmed money goes into the chain the moment it is confirmed
create or replace function _k3_chain_payment() returns trigger language plpgsql security definer set search_path to 'public' as $$
begin
  if new.status = 'paid' and old.status is distinct from 'paid' and new.id not like 'wire\_%' then
    perform k3_chain_add('payment', coalesce(new.receipt, new.id), new.amount);
  end if;
  return new;
end $$;
drop trigger if exists k3_chain_payment on k3_payments;
create trigger k3_chain_payment after update on k3_payments for each row execute function _k3_chain_payment();

create or replace function _k3_chain_deal() returns trigger language plpgsql security definer set search_path to 'public' as $$
begin perform k3_chain_add('deal:' || new.kind, new.deal, null); return new; end $$;
drop trigger if exists k3_chain_deal on k3_deal_events;
create trigger k3_chain_deal after insert on k3_deal_events for each row execute function _k3_chain_deal();

create or replace function _k3_chain_fund() returns trigger language plpgsql security definer set search_path to 'public' as $$
begin perform k3_chain_add('fund:' || new.kind, coalesce(new.ref, 'fund-' || new.fund_id), new.amount); return new; end $$;
drop trigger if exists k3_chain_fund on k3_fund_events;
create trigger k3_chain_fund after insert on k3_fund_events for each row execute function _k3_chain_fund();

create or replace function _k3_chain_loan() returns trigger language plpgsql security definer set search_path to 'public' as $$
begin perform k3_chain_add('loan:repaid', coalesce(new.ref, 'loan-' || new.loan_id), new.amount); return new; end $$;
drop trigger if exists k3_chain_loan on k3_loan_payments;
create trigger k3_chain_loan after insert on k3_loan_payments for each row execute function _k3_chain_loan();

-- ---------- pledge milestones ----------
create table if not exists k3_pledge_milestones (
  id bigint generated always as identity primary key,
  pledge_id text not null references k3_pledges(id),
  n int not null check (n between 1 and 50),
  what text not null check (length(what) between 3 and 200),
  amount numeric not null check (amount > 0),
  status text not null default 'locked' check (status in ('locked', 'unlocked')),
  proof_ref text unique,                -- the confirmed payment that unlocked it; one payment unlocks one milestone, once
  unlocked_at timestamptz,
  unique (pledge_id, n)
);
alter table k3_pledge_milestones enable row level security;

create or replace function admin_pledge_milestone_add(secret text, p_pledge text, p_what text, p_amount numeric) returns int language plpgsql security definer set search_path to 'public' as $$
declare pl k3_pledges; used numeric; nn int;
begin
  if not _is_admin(secret) then raise exception 'unauthorized'; end if;
  select * into pl from k3_pledges where id = p_pledge for update;
  if pl.id is null then raise exception 'No such pledge.'; end if;
  if pl.status in ('funded', 'withdrawn') then raise exception 'This pledge is closed.'; end if;
  if pl.status = 'signed' then raise exception 'This pledge is signed: its milestones are fixed.'; end if;
  select coalesce(sum(amount), 0), coalesce(max(n), 0) + 1 into used, nn from k3_pledge_milestones where pledge_id = p_pledge;
  if p_amount is null or p_amount <= 0 or used + p_amount > pl.amount then raise exception 'Milestones can''t add up to more than the pledge (% % left).', pl.currency, pl.amount - used; end if;
  insert into k3_pledge_milestones(pledge_id, n, what, amount) values (p_pledge, nn, trim(p_what), p_amount);
  return nn;
end $$;

-- signing is the second tick: both sides agree the terms. Money still counts only when it arrives.
create or replace function admin_pledge_sign(secret text, p_pledge text) returns void language plpgsql security definer set search_path to 'public' as $$
begin
  if not _is_admin(secret) then raise exception 'unauthorized'; end if;
  if not exists(select 1 from k3_pledge_milestones where pledge_id = p_pledge) then raise exception 'Add at least one milestone before signing.'; end if;
  update k3_pledges set status = 'signed', signed_at = now() where id = p_pledge and status = 'proposed';
  if not found then raise exception 'Only a proposed pledge can be signed.'; end if;
end $$;

-- the unlock: a milestone opens only with a payment that really arrived, in order, used once
create or replace function admin_pledge_unlock(secret text, p_pledge text, p_n int, p_payment text) returns json language plpgsql security definer set search_path to 'public' as $$
declare pl k3_pledges; m k3_pledge_milestones; pay k3_payments; cur text; s bigint; left_ int;
begin
  if not _is_admin(secret) then raise exception 'unauthorized'; end if;
  select * into pl from k3_pledges where id = p_pledge for update;    -- one unlock per pledge at a time
  if pl.id is null then raise exception 'No such pledge.'; end if;
  if pl.status <> 'signed' then raise exception 'Sign the pledge first (it is %).', pl.status; end if;
  select * into m from k3_pledge_milestones where pledge_id = p_pledge and n = p_n;
  if m.id is null then raise exception 'No milestone % on this pledge.', p_n; end if;
  if m.status = 'unlocked' then raise exception 'Milestone % is already unlocked.', p_n; end if;
  if exists(select 1 from k3_pledge_milestones where pledge_id = p_pledge and n < p_n and status = 'locked') then raise exception 'Unlock the milestones before % first.', p_n; end if;
  select * into pay from k3_payments where id = p_payment or receipt = upper(p_payment) limit 1;
  if pay.id is null then raise exception 'No payment with that reference reached K3.'; end if;
  if pay.id like 'wire\_%' then raise exception 'Money typed by hand can''t unlock a milestone. Only confirmed money can.'; end if;
  if pay.status <> 'paid' then raise exception 'That payment is not confirmed (it is %).', pay.status; end if;
  cur := case when pay.product = 'global' then 'USD' else 'KES' end;
  if cur <> pl.currency then raise exception 'That payment is in %, the pledge is in %.', cur, pl.currency; end if;
  if pay.amount < m.amount then raise exception 'That payment is % %, the milestone needs % %.', cur, pay.amount, pl.currency, m.amount; end if;
  if exists(select 1 from k3_pledge_milestones where proof_ref = pay.id) then raise exception 'That payment already unlocked a milestone.'; end if;
  update k3_pledge_milestones set status = 'unlocked', proof_ref = pay.id, unlocked_at = now() where id = m.id;
  s := k3_chain_add('milestone', p_pledge || '#' || p_n || ':' || coalesce(pay.receipt, pay.id), m.amount);
  select count(*) into left_ from k3_pledge_milestones where pledge_id = p_pledge and status = 'locked';
  if left_ = 0 and (select sum(amount) from k3_pledge_milestones where pledge_id = p_pledge) >= pl.amount then
    update k3_pledges set status = 'funded' where id = p_pledge;
  end if;
  return json_build_object('unlocked', p_n, 'chain_seq', s, 'milestones_left', left_);
end $$;
