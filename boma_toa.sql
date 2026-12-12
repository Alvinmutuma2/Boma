-- ============================================================
-- TOA — the box's only exit. Every payout out of your Paystack balance is written here.
-- Only the k3pay function (service role) can read or write it. No public access.
-- ============================================================
create table if not exists k3_toa (
  id text primary key,                       -- toa_xxxxxxxx, also the Paystack transfer reference
  amount numeric not null check (amount > 0),
  to_phone text not null,                    -- always your own number
  status text not null default 'sending',    -- sending | landed | failed | reversed
  transfer_code text,
  reason text,
  created_at timestamptz not null default now(),
  done_at timestamptz
);
alter table k3_toa enable row level security;
