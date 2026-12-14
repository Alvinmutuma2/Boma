// K3 BTC: Supabase Edge Function "btc". International payments, priced and paid in bitcoin.
// Prices are in sats (1 BTC = 100,000,000 sats). There is no dollar anywhere in this file.
//
// Public routes (k3nya.com and any page you allow):
//   GET  /btc/prices                      what each product costs in sats
//   POST /btc/invoice {product, contact}  makes a bill: a fresh address + the sats to send
//   GET  /btc/status?id=btc_xxx           asks the bitcoin chain if the bill is paid
//   GET  /btc/health
// Boma routes (need the Boma passphrase as "secret"):
//   POST /btc/admin-bills  {secret}                   every bill, newest first
//   POST /btc/admin-price  {secret, product, sats}    set or change a price
//
// Secrets to set in Supabase > Edge Functions > Secrets:
//   BTC_XPUB   your wallet's PUBLIC key (zpub..., ypub... or xpub...). It can make addresses, never spend.
// Optional:
//   BTC_CONFS  confirmations before a bill counts as paid (default 1)
//   ALLOW_ORIGIN  pages allowed to call this (default https://k3nya.com)
import { createClient } from "npm:@supabase/supabase-js@2";
import { HDKey } from "npm:@scure/bip32@1.6.2";
import { bech32, createBase58check } from "npm:@scure/base@1.2.4";
import { sha256 } from "npm:@noble/hashes@1.7.1/sha256";
import { ripemd160 } from "npm:@noble/hashes@1.7.1/ripemd160";

const env = (k: string, d = "") => Deno.env.get(k) ?? d;
const CONFS = Math.max(1, Number(env("BTC_CONFS", "1")) || 1);
const CHAIN = ["https://mempool.space/api", "https://blockstream.info/api"]; // public explorers, tried in order
const ALLOW = env("ALLOW_ORIGIN", "https://k3nya.com").split(",");
const db = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"));

// ---------- addresses from your public key (no private key ever touches the server) ----------
const b58 = createBase58check(sha256);
const VERS: Record<string, { v: number; type: "wpkh" | "sh-wpkh" }> = {
  xpub: { v: 0x0488b21e, type: "wpkh" },    // most wallets that export "xpub" for native segwit
  ypub: { v: 0x049d7cb2, type: "sh-wpkh" }, // addresses starting with 3
  zpub: { v: 0x04b24746, type: "wpkh" },    // addresses starting with bc1q
};
const hash160 = (b: Uint8Array) => ripemd160(sha256(b));
export function deriveAddress(extPub: string, index: number): string {
  const kind = VERS[extPub.slice(0, 4)];
  if (!kind) throw new Error("BTC_XPUB must start with zpub, ypub or xpub (mainnet).");
  const raw = b58.decode(extPub);
  const asX = new Uint8Array(raw); // switch the version bytes to plain xpub so the library can read it
  new DataView(asX.buffer).setUint32(0, VERS.xpub.v);
  const child = HDKey.fromExtendedKey(b58.encode(asX)).deriveChild(0).deriveChild(index); // receive chain 0
  const h = hash160(child.publicKey!);
  if (kind.type === "wpkh") return bech32.encode("bc", [0, ...bech32.toWords(h)]);
  const script = new Uint8Array([0x00, 0x14, ...h]);
  return b58.encode(new Uint8Array([0x05, ...hash160(script)]));
}

// ---------- small helpers ----------
function cors(req: Request): Record<string, string> {
  const o = req.headers.get("origin") ?? "";
  return ALLOW.includes(o) || ALLOW.includes("*")
    ? { "Access-Control-Allow-Origin": o, "Access-Control-Allow-Headers": "content-type, authorization", "Access-Control-Allow-Methods": "GET,POST,OPTIONS" }
    : {};
}
const json = (req: Request, code: number, obj: unknown) =>
  new Response(JSON.stringify(obj), { status: code, headers: { "Content-Type": "application/json", ...cors(req) } });
const rid = () => "btc_" + Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, "0")).join("");
const btc = (sats: number) => (sats / 1e8).toFixed(8);
function contactOk(x: unknown) {
  const s = String(x ?? "").trim().toLowerCase();
  if (/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s) && s.length <= 120) return s;
  const p = s.replace(/[^\d+]/g, "");
  return /^\+?\d{8,15}$/.test(p) ? p : null; // any country's phone number
}
async function isAdmin(secret: unknown) {
  if (typeof secret !== "string" || !secret) return false;
  const { data } = await db.from("app_secrets").select("v").eq("k", "admin").maybeSingle();
  return !!data && data.v === secret;
}
async function chain(path: string) {
  for (const base of CHAIN) {
    try { const r = await fetch(base + path); if (r.ok) return await r.json(); } catch { /* next explorer */ }
  }
  throw new Error("The bitcoin chain didn't answer. Try again in a minute.");
}

// Read the address on the chain and move the bill forward. Never moves backwards.
type Bill = { id: string; address: string; sats: number; status: string; product: string; contact: string; created_at: string; paid_at: string | null; received: number; seen: number };
export async function check(bill: Bill): Promise<Bill> {
  if (bill.status === "paid") return bill;
  const [txs, tip] = await Promise.all([chain(`/address/${bill.address}/txs`), chain("/blocks/tip/height")]);
  let confirmed = 0, seen = 0; const ids: string[] = [];
  for (const tx of txs as Array<{ txid: string; status: { confirmed: boolean; block_height?: number }; vout: Array<{ scriptpubkey_address?: string; value: number }> }>) {
    const got = tx.vout.filter((o) => o.scriptpubkey_address === bill.address).reduce((a, o) => a + o.value, 0);
    if (!got) continue;
    ids.push(tx.txid); seen += got;
    const confs = tx.status.confirmed && tx.status.block_height ? Number(tip) - tx.status.block_height + 1 : 0;
    if (confs >= CONFS) confirmed += got;
  }
  const status = confirmed >= bill.sats ? "paid" : seen >= bill.sats ? "seen" : seen > 0 ? "short" : "waiting";
  const upd: Record<string, unknown> = { status, received: confirmed, seen, txids: ids };
  if (status === "paid") upd.paid_at = new Date().toISOString();
  const { data } = await db.from("k3_btc_invoices").update(upd).eq("id", bill.id).neq("status", "paid").select("*").maybeSingle();
  return (data as Bill) ?? { ...bill, ...upd } as Bill;
}
export const view = (b: Bill) => ({
  id: b.id, product: b.product, status: b.status, address: b.address,
  sats: b.sats, btc: btc(b.sats), received_sats: b.received, seen_sats: b.seen,
  left_sats: Math.max(0, b.sats - b.seen), uri: `bitcoin:${b.address}?amount=${btc(Math.max(0, b.sats - b.seen) || b.sats)}&label=K3`,
  confirmations_needed: CONFS, created_at: b.created_at, paid_at: b.paid_at,
  note: b.status === "paid" ? "Paid. Confirmed on the bitcoin chain."
    : b.status === "seen" ? `Seen on the chain. Counts as paid after ${CONFS} confirmation${CONFS > 1 ? "s" : ""} (about ${CONFS * 10} minutes).`
    : b.status === "short" ? `Part of it arrived. Send the remaining ${Math.max(0, b.sats - b.seen)} sats to the same address.`
    : "Waiting for bitcoin to arrive at this address.",
});

Deno.serve(async (req) => {
  const url = new URL(req.url);
  const route = url.pathname.replace(/\/+$/, "").split("/").pop();
  try {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });

    if (route === "health" || route === "btc")
      return json(req, 200, { ok: true, rail: "bitcoin", unit: "sats", xpub: !!env("BTC_XPUB"), confirmations: CONFS });

    if (route === "prices" && req.method === "GET") {
      const { data } = await db.from("k3_btc_prices").select("product,sats").order("product");
      return json(req, 200, (data ?? []).map((p) => ({ ...p, btc: btc(Number(p.sats)) })));
    }

    // Make a bill: price from the server (never from the page), a fresh address for this bill only.
    if (route === "invoice" && req.method === "POST") {
      const xpub = env("BTC_XPUB");
      if (!xpub) return json(req, 503, { error: "Bitcoin payments are not switched on yet." });
      const b = await req.json().catch(() => ({}));
      const contact = contactOk(b.contact);
      if (!contact) return json(req, 400, { error: "Enter an email or a phone number with its country code." });
      const product = String(b.product ?? "");
      const { data: price } = await db.from("k3_btc_prices").select("sats").eq("product", product).maybeSingle();
      if (!price) return json(req, 404, { error: "This isn't priced in bitcoin yet." });
      const id = rid();
      const { data: row, error } = await db.from("k3_btc_invoices").insert({ id, product, contact, sats: price.sats }).select("idx").single();
      if (error || !row) throw new Error(error?.message ?? "Could not make the bill.");
      const address = deriveAddress(xpub, Number(row.idx));
      const { data: bill } = await db.from("k3_btc_invoices").update({ address }).eq("id", id).select("*").single();
      return json(req, 200, view(bill as Bill));
    }

    if (route === "status" && req.method === "GET") {
      const id = url.searchParams.get("id") ?? "";
      const { data } = await db.from("k3_btc_invoices").select("*").eq("id", id).maybeSingle();
      if (!data || !data.address) return json(req, 404, { error: "No such bill." });
      return json(req, 200, view(await check(data as Bill)));
    }

    // ---- Boma ----
    if (route === "admin-bills" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      if (!await isAdmin(b.secret)) return json(req, 401, { error: "unauthorized" });
      const { data } = await db.from("k3_btc_invoices").select("*").order("created_at", { ascending: false }).limit(200);
      const bills = data as Bill[] ?? [];
      // refresh the open ones that were made in the last 7 days (chain lookups are free but not instant)
      const fresh = await Promise.all(bills.map((x) => x.status !== "paid" && x.address && Date.now() - new Date(x.created_at).getTime() < 7 * 864e5 ? check(x).catch(() => x) : x));
      const paid = fresh.filter((x) => x.status === "paid");
      return json(req, 200, { confirmations: CONFS, paid_sats: paid.reduce((a, x) => a + Number(x.received), 0), bills: fresh.map(view).map((v, i) => ({ ...v, contact: fresh[i].contact })) });
    }
    if (route === "admin-price" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      if (!await isAdmin(b.secret)) return json(req, 401, { error: "unauthorized" });
      const product = String(b.product ?? "").trim().toLowerCase(), sats = Math.floor(Number(b.sats));
      if (!/^[a-z0-9_]{2,30}$/.test(product)) return json(req, 400, { error: "Product name: letters, numbers or _ only." });
      if (!(sats >= 546)) return json(req, 400, { error: "At least 546 sats. Bitcoin can't send less than that." });
      await db.from("k3_btc_prices").upsert({ product, sats, updated_at: new Date().toISOString() });
      return json(req, 200, { product, sats, btc: btc(sats) });
    }

    return json(req, 404, { error: "Unknown route" });
  } catch (e) {
    return json(req, 500, { error: String((e as Error)?.message ?? e) });
  }
});
