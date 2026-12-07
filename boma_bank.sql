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
