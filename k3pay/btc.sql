-- ============================================================
-- K3 BTC — international payments, priced and paid in bitcoin (sats), never in dollars.
-- Paste all of this into Supabase > SQL Editor and tap Run. Safe to run twice.
-- Only the "btc" Edge Function (service role) can read or write these tables.
-- ============================================================

-- What each product costs in sats. You set these from Boma. No dollar conversion anywhere.
create table if not exists k3_btc_prices (
  product    text primary key,            -- same names as K3 Pay: join, bc, earner, premium, chama, global, ...
  sats       bigint not null check (sats >= 546),  -- 546 sats is bitcoin's smallest payable output
  updated_at timestamptz not null default now()
);
alter table k3_btc_prices enable row level security;

-- One row per bill. Each bill gets its own fresh address from your wallet's public key (xpub),
-- so a payment can only belong to one bill. The server never holds a private key.
create table if not exists k3_btc_invoices (
  idx          bigserial unique,              -- which address of your wallet this bill uses (m/0/idx)
  id           text primary key,              -- btc_xxxxxxxx
  product      text not null,
  contact      text not null,                 -- email or phone of the payer
  sats         bigint not null,               -- price at the moment the bill was made
  address      text,
  status       text not null default 'waiting',  -- waiting | seen | short | paid
  received     bigint not null default 0,     -- sats that reached the address (confirmed)
  seen         bigint not null default 0,     -- sats seen, including not yet confirmed
  txids        text[],
  created_at   timestamptz not null default now(),
  paid_at      timestamptz
);
alter table k3_btc_invoices enable row level security;
create index if not exists k3_btc_invoices_open on k3_btc_invoices(status) where status <> 'paid';
