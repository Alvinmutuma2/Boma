-- K3 Pay: one table that remembers every KSh 1 join payment.
-- Paste all of this into Supabase > SQL Editor and tap Run.
create table if not exists public.k3_payments (
  id          text primary key,          -- M-Pesa CheckoutRequestID
  phone       text not null,
  amount      numeric not null default 1,
  status      text not null default 'waiting',  -- waiting | paid | failed
  receipt     text,
  code        text unique,               -- K3 access code, made after M-Pesa confirms
  reason      text,
  created_at  timestamptz not null default now(),
  done_at     timestamptz
);
-- Locked: only the k3pay function (service role) can read or write it.
alter table public.k3_payments enable row level security;

-- If you already ran the first version, this adds the code column:
alter table public.k3_payments add column if not exists code text unique;
