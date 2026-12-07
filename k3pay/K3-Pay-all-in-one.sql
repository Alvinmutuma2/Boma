-- K3 Pay: everything in one paste. Supabase > SQL Editor > paste all > Run.

-- K3 Pay: one table that remembers every KSh 1 join payment.
-- Paste all of this into Supabase > SQL Editor and tap Run.
create table if not exists public.k3_payments (
  id          text primary key,          -- M-Pesa CheckoutRequestID
  phone       text not null,
  amount      numeric not null default 1,
  status      text not null default 'waiting',  -- waiting | paid | failed
  receipt     text unique,              -- one M-Pesa receipt = one key
  code        text unique,               -- the key, made after M-Pesa confirms (K3- RE- BC- RP-)
  product     text not null default 'join', -- join | realestates | bc | rentpay
  expires_at  timestamptz,                  -- for 30-day keys (BC-, RP-)
  reason      text,
  created_at  timestamptz not null default now(),
  done_at     timestamptz
);
-- Locked: only the k3pay function (service role) can read or write it.
alter table public.k3_payments enable row level security;

-- If you already ran the first version, this adds the code column:
alter table public.k3_payments add column if not exists code text unique;
alter table public.k3_payments add column if not exists product text not null default 'join';
alter table public.k3_payments add column if not exists expires_at timestamptz;


-- K3 Messages: users, sessions and messages. Run AFTER k3pay-table.sql.
-- Everything is locked (no public access). Only the k3pay function reads or writes it.

create table if not exists public.k3_users (
  phone      text primary key,              -- 2547XXXXXXXX
  code       text not null,                 -- the K3 key they got when they paid
  joined     boolean not null default false,-- pressed Join
  created_at timestamptz not null default now()
);

create table if not exists public.k3_sessions (
  token      text primary key,
  phone      text not null references public.k3_users(phone) on delete cascade,
  created_at timestamptz not null default now()
);

create table if not exists public.k3_messages (
  id         bigint generated always as identity primary key,
  phone      text not null references public.k3_users(phone) on delete cascade,
  from_k3    boolean not null,              -- true = from you (the K3nyan) or the system
  kind       text not null default 'text',  -- text | key
  body       text not null,
  seen       boolean not null default false,-- you have read it in Boma
  created_at timestamptz not null default now()
);
create index if not exists k3_messages_phone_id on public.k3_messages(phone, id);

alter table public.k3_users    enable row level security;
alter table public.k3_sessions enable row level security;
alter table public.k3_messages enable row level security;


-- ============================================================
-- BOMA BANK — your K3 Pay money, visible only with your Boma passphrase.
-- Run in the same Supabase SQL editor, AFTER k3pay-table.sql.
-- It records money; your M-Pesa till holds it.
-- ============================================================
create or replace function admin_bank(secret text)
returns setof k3_payments language plpgsql security definer set search_path=public as $$
begin
  if not _is_admin(secret) then raise exception 'unauthorized'; end if;
  return query select * from k3_payments order by created_at desc limit 500;
end;$$;
grant execute on function admin_bank(text) to anon;


