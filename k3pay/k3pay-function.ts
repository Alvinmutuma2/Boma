// K3 Pay: Supabase Edge Function named "k3pay".
// Routes: POST /stk  POST /callback  GET /status?id=  GET /health
//         POST /c2b-confirm  POST /c2b-validate  GET /c2b-register?key=   (KPLC-style paybill trigger)
//         POST /login  GET /inbox  POST /join  POST /send   (K3 Messages)
//         POST /admin-threads  /admin-thread  /admin-reply   (you, with the Boma passphrase)
// Secrets: CALLBACK_SECRET (any long random text: proves callbacks come from M-Pesa), REGISTER_KEY
// Secrets to add in Supabase: CONSUMER_KEY, CONSUMER_SECRET
// (sandbox works with only those two; for live add DARAJA_ENV=production, SHORTCODE, PASSKEY,
//  and for a till TRANSACTION_TYPE=CustomerBuyGoodsOnline and PARTY_B=your till number)
import { createClient } from "npm:@supabase/supabase-js@2";

const env = (k: string, d = "") => Deno.env.get(k) ?? d;
const LIVE = env("DARAJA_ENV") === "production";
const HOST = LIVE ? "https://api.safaricom.co.ke" : "https://sandbox.safaricom.co.ke";
const SHORTCODE = env("SHORTCODE", "174379");
const PASSKEY = env("PASSKEY", "bfb279f9aa9bdbcf158e97dd71a467cd2e0c893059b10f78e6b72ada1ed2c919");
const TYPE = env("TRANSACTION_TYPE", "CustomerPayBillOnline");
const PARTY_B = env("PARTY_B", SHORTCODE);
const AMOUNT = Number(env("AMOUNT", "1"));
// What each payment buys. The SERVER sets the price; the page only names the product.
const PRODUCTS: Record<string, { prefix: string; amount: number; days: number | null }> = {
  join: { prefix: "K3", amount: AMOUNT, days: null },
  realestates: { prefix: "RE", amount: 1500, days: null },
  bc: { prefix: "BC", amount: 6000, days: 30 },
  rentpay: { prefix: "RP", amount: 35000, days: 30 },
};
const SECRET = env("CALLBACK_SECRET"); // random text you set; M-Pesa calls back with it
const secretOk = (req: Request) => !SECRET || new URL(req.url).searchParams.get("t") === SECRET;
const ALLOW = env("ALLOW_ORIGIN", "https://k3nya.com").split(",");
const BASE = env("SUPABASE_URL") + "/functions/v1/k3pay";
const db = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"));

function cors(req: Request): Record<string, string> {
  const o = req.headers.get("origin") ?? "";
  return ALLOW.includes(o) || ALLOW.includes("*")
    ? { "Access-Control-Allow-Origin": o, "Access-Control-Allow-Headers": "content-type, authorization", "Access-Control-Allow-Methods": "GET,POST,OPTIONS" }
    : {};
}
const json = (req: Request, code: number, obj: unknown) =>
  new Response(JSON.stringify(obj), { status: code, headers: { "Content-Type": "application/json", ...cors(req) } });

function makeCode(prefix = "K3") {
  const abc = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const rnd = crypto.getRandomValues(new Uint8Array(6));
  return prefix + "-" + Array.from(rnd, (b) => abc[b % abc.length]).join("");
}
// ---- K3 Messages helpers ----
const hex = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, "0")).join("");
// make the user (if new) and drop the key into their inbox as the first message
async function welcome(phone: string, code: string, receipt: string) {
  const { data: u } = await db.from("k3_users").select("code").eq("phone", phone).maybeSingle();
  if (u) return u.code; // already a member: keep their first key
  await db.from("k3_users").insert({ phone, code });
  await db.from("k3_messages").insert({ phone, from_k3: true, kind: "key",
    body: `✓ KSh 1 received · M-Pesa ${receipt}\nYour K3 key: ${code}\nPress Join to speak to the K3nyan.` });
  return code;
}
async function who(req: Request) {
  const t = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!t) return null;
  const { data } = await db.from("k3_sessions").select("phone").eq("token", t).maybeSingle();
  return data?.phone ?? null;
}
async function isAdmin(secret: unknown) {
  if (typeof secret !== "string" || !secret) return false;
  const { data } = await db.from("app_secrets").select("v").eq("k", "admin").maybeSingle();
  return !!data && data.v === secret;
}

let tok = "", tokUntil = 0;
async function token() {
  if (tok && Date.now() < tokUntil) return tok;
  const auth = btoa(env("CONSUMER_KEY") + ":" + env("CONSUMER_SECRET"));
  const r = await fetch(HOST + "/oauth/v1/generate?grant_type=client_credentials", { headers: { Authorization: "Basic " + auth } });
  const j = await r.json().catch(() => ({}));
  if (!j.access_token) throw new Error("Daraja login failed. Check CONSUMER_KEY and CONSUMER_SECRET.");
  tok = j.access_token; tokUntil = Date.now() + 50 * 60 * 1000;
  return tok;
}
function phone254(p: string) {
  p = String(p ?? "").replace(/\D/g, "");
  if (/^0[17]\d{8}$/.test(p)) return "254" + p.slice(1);
  if (/^254[17]\d{8}$/.test(p)) return p;
  return null;
}
function nairobiStamp() {
  const d = new Date(Date.now() + 3 * 3600 * 1000).toISOString(); // UTC+3
  return d.slice(0, 19).replace(/\D/g, "");
}

Deno.serve(async (req) => {
  const path = new URL(req.url).pathname.replace(/\/+$/, "");
  const route = path.slice(path.lastIndexOf("/") + 1);
  try {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });

    // 1. The page asks for a payment
    if (req.method === "POST" && route === "stk") {
      const b = await req.json().catch(() => ({}));
      const p = phone254(b.phone);
      if (!p) return json(req, 400, { error: "Enter a Safaricom number like 0712345678" });
      const product = PRODUCTS[String(b.product ?? "join")] ? String(b.product ?? "join") : "join";
      const price = PRODUCTS[product].amount; // never taken from the page
      const ts = nairobiStamp();
      const r = await fetch(HOST + "/mpesa/stkpush/v1/processrequest", {
        method: "POST",
        headers: { Authorization: "Bearer " + await token(), "Content-Type": "application/json" },
        body: JSON.stringify({
          BusinessShortCode: SHORTCODE, Password: btoa(SHORTCODE + PASSKEY + ts), Timestamp: ts,
          TransactionType: TYPE, Amount: price, PartyA: p, PartyB: PARTY_B, PhoneNumber: p,
          CallBackURL: BASE + "/callback" + (SECRET ? "?t=" + encodeURIComponent(SECRET) : ""),
          AccountReference: "K3-" + product.toUpperCase(), TransactionDesc: "K3 " + product,
        }),
      });
      const j = await r.json().catch(() => ({}));
      if (j.ResponseCode !== "0") return json(req, 502, { error: j.errorMessage || j.ResponseDescription || "M-Pesa did not accept the request" });
      await db.from("k3_payments").insert({ id: j.CheckoutRequestID, phone: p, amount: price, product });
      return json(req, 200, { id: j.CheckoutRequestID });
    }

    // 2. M-Pesa reports back
    if (req.method === "POST" && route === "callback") {
      if (!secretOk(req)) return json(req, 200, { ResultCode: 0, ResultDesc: "Accepted" }); // not from M-Pesa: ignore
      const b = await req.json().catch(() => ({}));
      const cb = b?.Body?.stkCallback;
      const { data: pending } = cb?.CheckoutRequestID
        ? await db.from("k3_payments").select("phone,product,amount,status").eq("id", cb.CheckoutRequestID).maybeSingle()
        : { data: null };
      if (pending && pending.status === "waiting") {
        // Ask Safaricom directly before trusting any "paid" message
        const ts = nairobiStamp();
        const q = await fetch(HOST + "/mpesa/stkpushquery/v1/query", {
          method: "POST",
          headers: { Authorization: "Bearer " + await token(), "Content-Type": "application/json" },
          body: JSON.stringify({ BusinessShortCode: SHORTCODE, Password: btoa(SHORTCODE + PASSKEY + ts), Timestamp: ts, CheckoutRequestID: cb.CheckoutRequestID }),
        }).then((r) => r.json()).catch(() => ({}));
        const confirmed = String(q.ResultCode) === "0";
        const items: { Name: string; Value: unknown }[] = cb.CallbackMetadata?.Item ?? [];
        const paidAmt = Number(items.find((i) => i.Name === "Amount")?.Value ?? 0);
        const prod = PRODUCTS[pending.product ?? "join"] ?? PRODUCTS.join;
        if (cb.ResultCode === 0 && !confirmed) {
          await db.from("k3_payments").update({ status: "failed", reason: "Not confirmed by Safaricom", done_at: new Date().toISOString() }).eq("id", cb.CheckoutRequestID);
        } else if (cb.ResultCode === 0 && paidAmt < prod.amount) {
          await db.from("k3_payments").update({ status: "failed", reason: "Paid less than the price", done_at: new Date().toISOString() }).eq("id", cb.CheckoutRequestID);
        } else if (cb.ResultCode === 0) {
          const get = (n: string) => items.find((i) => i.Name === n)?.Value;
          // the access code is made here, on the server, only after M-Pesa confirms
          const receipt = String(get("MpesaReceiptNumber") ?? "");
          const code = makeCode(prod.prefix);
          const finalCode = pending.product === "join" || !pending.product ? await welcome(pending.phone, code, receipt) : code;
          const expires = prod.days ? new Date(Date.now() + prod.days * 86400000).toISOString() : null;
          await db.from("k3_payments").update({ status: "paid", code: finalCode, receipt, amount: paidAmt, expires_at: expires, done_at: new Date().toISOString() }).eq("id", cb.CheckoutRequestID);
        } else {
          await db.from("k3_payments").update({ status: "failed", reason: cb.ResultCode === 1032 ? "You cancelled the payment" : cb.ResultDesc, done_at: new Date().toISOString() }).eq("id", cb.CheckoutRequestID);
        }
      }
      return json(req, 200, { ResultCode: 0, ResultDesc: "Accepted" });
    }

    // 2b. KPLC-style: someone pays K3's paybill from the M-Pesa menu, account = their phone number
    if (req.method === "POST" && route === "c2b-validate") {
      return json(req, 200, { ResultCode: "0", ResultDesc: "Accepted" });
    }
    if (req.method === "POST" && route === "c2b-confirm") {
      if (!secretOk(req)) return json(req, 200, { ResultCode: "0", ResultDesc: "Accepted" });
      const b = await req.json().catch(() => ({}));
      const receipt = String(b.TransID ?? ""), amount = Number(b.TransAmount ?? 0);
      const acct = phone254(String(b.BillRefNumber ?? "")); // the phone number they typed as account
      if (receipt && amount >= AMOUNT) {
        // the amount that really landed decides the product: biggest price it covers
        const [product, prod] = Object.entries(PRODUCTS).filter(([, v]) => amount >= v.amount).sort((x, y) => y[1].amount - x[1].amount)[0];
        const code = product === "join" && acct ? await welcome(acct, makeCode("K3"), receipt) : makeCode(prod.prefix);
        const expires = prod.days ? new Date(Date.now() + prod.days * 86400000).toISOString() : null;
        await db.from("k3_payments").insert({ id: receipt, phone: acct ?? String(b.BillRefNumber ?? ""), amount, product, status: "paid", receipt, code, expires_at: expires, done_at: new Date().toISOString() });
      }
      return json(req, 200, { ResultCode: "0", ResultDesc: "Accepted" });
    }
    // one-time: tell Safaricom where to send paybill payments (call with ?key=REGISTER_KEY)
    if (req.method === "GET" && route === "c2b-register") {
      if (!env("REGISTER_KEY") || new URL(req.url).searchParams.get("key") !== env("REGISTER_KEY")) return json(req, 403, { error: "forbidden" });
      const r = await fetch(HOST + "/mpesa/c2b/v2/registerurl", {
        method: "POST",
        headers: { Authorization: "Bearer " + await token(), "Content-Type": "application/json" },
        body: JSON.stringify({ ShortCode: SHORTCODE, ResponseType: "Completed", ConfirmationURL: BASE + "/c2b-confirm" + (SECRET ? "?t=" + encodeURIComponent(SECRET) : ""), ValidationURL: BASE + "/c2b-validate" }),
      });
      return json(req, 200, await r.json().catch(() => ({})));
    }

    // 4. Sign in: phone + key (from the page) or phone + M-Pesa receipt (paid from the menu)
    if (req.method === "POST" && route === "login") {
      const b = await req.json().catch(() => ({}));
      const p = phone254(b.phone);
      if (!p) return json(req, 400, { error: "Enter a Safaricom number like 0712345678" });
      const { data: u } = await db.from("k3_users").select("code").eq("phone", p).maybeSingle();
      let ok = !!u && typeof b.code === "string" && b.code.trim().toUpperCase() === u.code;
      if (!ok && u && typeof b.receipt === "string" && b.receipt.trim()) {
        const { data: pr } = await db.from("k3_payments").select("id").eq("phone", p).eq("status", "paid").eq("receipt", b.receipt.trim().toUpperCase()).maybeSingle();
        ok = !!pr;
      }
      if (!ok) return json(req, 401, { error: "We couldn't match that. Check your number and the code or M-Pesa receipt." });
      const token = hex(32);
      await db.from("k3_sessions").insert({ token, phone: p });
      return json(req, 200, { token, code: u!.code });
    }
    // 5. Inbox and sending (needs the session token)
    if (route === "inbox" && req.method === "GET") {
      const p = await who(req); if (!p) return json(req, 401, { error: "Sign in again" });
      const since = Number(new URL(req.url).searchParams.get("since") ?? 0);
      const { data: u } = await db.from("k3_users").select("joined,code").eq("phone", p).maybeSingle();
      const { data } = await db.from("k3_messages").select("id,from_k3,kind,body,created_at").eq("phone", p).gt("id", since).order("id").limit(200);
      return json(req, 200, { joined: u?.joined ?? false, code: u?.code, messages: data ?? [] });
    }
    if (route === "join" && req.method === "POST") {
      const p = await who(req); if (!p) return json(req, 401, { error: "Sign in again" });
      await db.from("k3_users").update({ joined: true }).eq("phone", p);
      return json(req, 200, { ok: true });
    }
    if (route === "send" && req.method === "POST") {
      const p = await who(req); if (!p) return json(req, 401, { error: "Sign in again" });
      const b = await req.json().catch(() => ({}));
      const body = String(b.body ?? "").trim().slice(0, 1000);
      if (!body) return json(req, 400, { error: "Type a message" });
      await db.from("k3_messages").insert({ phone: p, from_k3: false, body });
      return json(req, 200, { ok: true });
    }
    // 6. You, from Boma (Boma passphrase)
    if (route === "admin-threads" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      if (!await isAdmin(b.secret)) return json(req, 403, { error: "unauthorized" });
      const { data } = await db.from("k3_messages").select("phone,from_k3,body,seen,created_at").order("id", { ascending: false }).limit(1000);
      const map = new Map<string, { phone: string; last: string; at: string; unread: number }>();
      for (const m of data ?? []) {
        const t = map.get(m.phone) ?? { phone: m.phone, last: m.body, at: m.created_at, unread: 0 };
        if (!m.from_k3 && !m.seen) t.unread++;
        map.set(m.phone, t);
      }
      return json(req, 200, [...map.values()]);
    }
    if (route === "admin-thread" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      if (!await isAdmin(b.secret)) return json(req, 403, { error: "unauthorized" });
      const { data } = await db.from("k3_messages").select("id,from_k3,kind,body,created_at").eq("phone", String(b.phone)).order("id").limit(500);
      await db.from("k3_messages").update({ seen: true }).eq("phone", String(b.phone)).eq("from_k3", false);
      return json(req, 200, data ?? []);
    }
    if (route === "admin-reply" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      if (!await isAdmin(b.secret)) return json(req, 403, { error: "unauthorized" });
      const body = String(b.body ?? "").trim().slice(0, 2000);
      if (!body) return json(req, 400, { error: "Type a message" });
      await db.from("k3_messages").insert({ phone: String(b.phone), from_k3: true, body });
      return json(req, 200, { ok: true });
    }

    // 3. The page checks the result
    if (req.method === "GET" && route === "status") {
      const id = new URL(req.url).searchParams.get("id") ?? "";
      const { data } = await db.from("k3_payments").select("status,receipt,reason,code,product,expires_at").eq("id", id).maybeSingle();
      return data ? json(req, 200, data) : json(req, 404, { status: "unknown" });
    }

    if (route === "health" || route === "k3pay") return json(req, 200, { ok: true, env: LIVE ? "production" : "sandbox", keys: !!env("CONSUMER_KEY") });
    return json(req, 404, { error: "not found" });
  } catch (e) {
    console.error(e);
    return json(req, 500, { error: e instanceof Error ? e.message : "Server error. Try again." });
  }
});
