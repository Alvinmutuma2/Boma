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
//   POST /btc/admin-state  {secret}                   on/off, first address, prices
//   POST /btc/admin-xpub   {secret, key, xpub}        paste your bc1 address or zpub (needs the Toa key)
//
// Secrets to set in Supabase > Edge Functions > Secrets:
//   (none needed) Paste your wallet's PUBLIC key (zpub) in Boma > Bitcoin, with your Toa key.
//   BTC_XPUB   optional fallback for the same public key.
// Optional:
//   BTC_CONFS  confirmations before a bill counts as paid (default 1)
//   ALLOW_ORIGIN  pages allowed to call this (default https://k3nya.com)
import { createClient } from "npm:@supabase/supabase-js@2";
import { HDKey } from "npm:@scure/bip32@1.6.2";
import { bech32, bech32m, createBase58check } from "npm:@scure/base@1.2.4";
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
// Where bitcoin lands, set in Boma (needs the Toa key). Two ways:
//   zpub  -> a fresh address for every bill
//   bc1…  -> one address; bills are told apart by a few extra sats each (an "amount tag")
async function xpubNow(): Promise<string> {
  const { data } = await db.from("app_secrets").select("v").eq("k", "btc_xpub").maybeSingle();
  return data?.v || env("BTC_XPUB");
}
async function addrNow(): Promise<string> {
  const { data } = await db.from("app_secrets").select("v").eq("k", "btc_address").maybeSingle();
  return data?.v || "";
}
export function addressOk(a: string): boolean {
  try {
    if (/^bc1q[02-9ac-hj-np-z]{38,58}$/.test(a)) { const d = bech32.decode(a as `bc1${string}`); return d.prefix === "bc" && d.words[0] === 0; }
    if (/^bc1p[02-9ac-hj-np-z]{58}$/.test(a)) { const d = bech32m.decode(a as `bc1${string}`); return d.prefix === "bc" && d.words[0] === 1; }
    if (/^[13][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(a)) { const d = b58.decode(a); return d.length === 21 && (d[0] === 0 || d[0] === 5); }
  } catch { /* not an address */ }
  return false;
}
async function sha256hex(s: string) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}
// The same Toa key that guards money leaving Paystack also guards where bitcoin arrives.
async function toaOk(secret: unknown, key: unknown) {
  if (!await isAdmin(secret) || typeof key !== "string" || key.length < 12) return false;
  const { data } = await db.from("app_secrets").select("v").eq("k", "toa").maybeSingle();
  return !!data?.v && data.v === await sha256hex("toa:" + key);
}
async function chain(path: string) {
  for (const base of CHAIN) {
    try { const r = await fetch(base + path); if (r.ok) return await r.json(); } catch { /* next explorer */ }
  }
  throw new Error("The bitcoin chain didn't answer. Try again in a minute.");
}

// Read the address on the chain and move the bill forward. Never moves backwards.
type Bill = { id: string; address: string; sats: number; status: string; product: string; contact: string; created_at: string; paid_at: string | null; received: number; seen: number };
type Tx = { txid: string; status: { confirmed: boolean; block_height?: number; block_time?: number }; vout: Array<{ scriptpubkey_address?: string; value: number }> };
// shared = one address for many bills: only a payment of EXACTLY the bill's sats, made after the bill, counts,
// and a payment already matched to another bill is never counted twice.
export async function check(bill: Bill, shared = false, taken: Set<string> = new Set()): Promise<Bill> {
  if (bill.status === "paid") return bill;
  const [txs, tip] = await Promise.all([chain(`/address/${bill.address}/txs`), chain("/blocks/tip/height")]);
  let confirmed = 0, seen = 0; const ids: string[] = [];
  const after = new Date(bill.created_at).getTime() / 1000 - 600;
  for (const tx of txs as Tx[]) {
    const got = tx.vout.filter((o) => o.scriptpubkey_address === bill.address).reduce((a, o) => a + o.value, 0);
    if (!got) continue;
    if (shared && (got !== Number(bill.sats) || taken.has(tx.txid) || (tx.status.block_time && tx.status.block_time < after))) continue;
    ids.push(tx.txid); seen += got;
    const confs = tx.status.confirmed && tx.status.block_height ? Number(tip) - tx.status.block_height + 1 : 0;
    if (confs >= CONFS) confirmed += got;
  }
  if (shared && seen > Number(bill.sats)) { seen = Number(bill.sats); confirmed = Math.min(confirmed, seen); } // two exact payments: count one
  const status = confirmed >= bill.sats ? "paid" : seen >= bill.sats ? "seen" : seen > 0 ? "short" : "waiting";
  const upd: Record<string, unknown> = { status, received: confirmed, seen, txids: ids };
  if (status === "paid") upd.paid_at = new Date().toISOString();
  const { data } = await db.from("k3_btc_invoices").update(upd).eq("id", bill.id).neq("status", "paid").select("*").maybeSingle();
  return (data as Bill) ?? { ...bill, ...upd } as Bill;
}
async function checkAny(bill: Bill): Promise<Bill> {
  const one = await addrNow();
  if (!one || bill.address !== one) return check(bill);
  const { data } = await db.from("k3_btc_invoices").select("txids").eq("address", one).eq("status", "paid").neq("id", bill.id);
  const taken = new Set((data ?? []).flatMap((r) => r.txids ?? []));
  return check(bill, true, taken);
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
      return json(req, 200, { ok: true, rail: "bitcoin", unit: "sats", on: !!(await xpubNow() || await addrNow()), confirmations: CONFS });

    if (route === "prices" && req.method === "GET") {
      const { data } = await db.from("k3_btc_prices").select("product,sats").order("product");
      return json(req, 200, (data ?? []).map((p) => ({ ...p, btc: btc(Number(p.sats)) })));
    }

    // Make a bill: price from the server (never from the page), a fresh address for this bill only.
    if (route === "invoice" && req.method === "POST") {
      const xpub = await xpubNow(), one = xpub ? "" : await addrNow();
      if (!xpub && !one) return json(req, 503, { error: "Bitcoin payments are not switched on yet." });
      const b = await req.json().catch(() => ({}));
      const contact = contactOk(b.contact);
      if (!contact) return json(req, 400, { error: "Enter an email or a phone number with its country code." });
      const product = String(b.product ?? "");
      const { data: price } = await db.from("k3_btc_prices").select("sats").eq("product", product).maybeSingle();
      if (!price) return json(req, 404, { error: "This isn't priced in bitcoin yet." });
      const id = rid();
      let sats = Number(price.sats);
      if (one) { // one address: add a tag of 1–999 sats that no other open bill is using
        const since = new Date(Date.now() - 7 * 864e5).toISOString();
        const { data: open } = await db.from("k3_btc_invoices").select("sats").eq("address", one).neq("status", "paid").gte("created_at", since);
        const used = new Set((open ?? []).map((o) => Number(o.sats)));
        const free = Array.from({ length: 999 }, (_, i) => sats + i + 1).filter((x) => !used.has(x));
        if (!free.length) return json(req, 503, { error: "Too many open bitcoin bills right now. Try again later." });
        sats = free[crypto.getRandomValues(new Uint32Array(1))[0] % free.length];
      }
      const { data: row, error } = await db.from("k3_btc_invoices").insert({ id, product, contact, sats }).select("idx").single();
      if (error || !row) throw new Error(error?.message ?? "Could not make the bill.");
      const address = one || deriveAddress(xpub, Number(row.idx));
      const { data: bill } = await db.from("k3_btc_invoices").update({ address }).eq("id", id).select("*").single();
      return json(req, 200, view(bill as Bill));
    }

    if (route === "status" && req.method === "GET") {
      const id = url.searchParams.get("id") ?? "";
      const { data } = await db.from("k3_btc_invoices").select("*").eq("id", id).maybeSingle();
      if (!data || !data.address) return json(req, 404, { error: "No such bill." });
      return json(req, 200, view(await checkAny(data as Bill)));
    }

    // ---- Boma ----
    if (route === "admin-bills" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      if (!await isAdmin(b.secret)) return json(req, 401, { error: "unauthorized" });
      const { data } = await db.from("k3_btc_invoices").select("*").order("created_at", { ascending: false }).limit(200);
      const bills = data as Bill[] ?? [];
      // refresh the open ones that were made in the last 7 days (chain lookups are free but not instant)
      const fresh: Bill[] = []; // one at a time, so two bills on one address can't claim the same payment
      for (const x of bills) fresh.push(x.status !== "paid" && x.address && Date.now() - new Date(x.created_at).getTime() < 7 * 864e5 ? await checkAny(x).catch(() => x) : x);
      const paid = fresh.filter((x) => x.status === "paid");
      return json(req, 200, { confirmations: CONFS, paid_sats: paid.reduce((a, x) => a + Number(x.received), 0), bills: fresh.map(view).map((v, i) => ({ ...v, contact: fresh[i].contact })) });
    }
    // Boma: is bitcoin on, which wallet (first address only, never the key itself), the prices
    if (route === "admin-state" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      if (!await isAdmin(b.secret)) return json(req, 401, { error: "unauthorized" });
      const x = await xpubNow(), one = x ? "" : await addrNow();
      const { data: prices } = await db.from("k3_btc_prices").select("product,sats").order("product");
      return json(req, 200, { on: !!(x || one), mode: x ? "zpub" : one ? "address" : null, first_address: x ? deriveAddress(x, 0) : one || null, confirmations: CONFS, prices: prices ?? [] });
    }
    // Paste your zpub. Needs the Toa key: whoever sets this decides where bitcoin lands.
    if (route === "admin-xpub" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      if (!await toaOk(b.secret, b.key)) return json(req, 403, { error: "That Toa key is wrong." });
      const x = String(b.xpub ?? "").trim();
      if (/^(xprv|yprv|zprv)/.test(x) || x.split(/\s+/).length >= 12) return json(req, 400, { error: "That's a PRIVATE key or secret words. Never paste those anywhere. Use your bc1 address or zpub." });
      if (/^(bc1|1|3)/.test(x)) {
        if (!addressOk(x)) return json(req, 400, { error: "That doesn't read as a Bitcoin address. Copy the bc1 line again." });
        await db.from("app_secrets").upsert({ k: "btc_address", v: x });
        await db.from("app_secrets").delete().eq("k", "btc_xpub");
        return json(req, 200, { ok: true, mode: "address", first_address: x, note: "Bitcoin is on. Every bill uses this one address with its own exact amount." });
      }
      let first: string;
      try { first = deriveAddress(x, 0); } catch { return json(req, 400, { error: "That doesn't read as a zpub. Copy it again from your wallet." }); }
      await db.from("app_secrets").upsert({ k: "btc_xpub", v: x });
      await db.from("app_secrets").delete().eq("k", "btc_address");
      return json(req, 200, { ok: true, first_address: first, note: "Check this first address matches the first receive address in your wallet." });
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
