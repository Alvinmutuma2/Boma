// K3 Pay on Paystack: Supabase Edge Function "k3pay".
// Routes: POST /stk (M-Pesa prompt via Paystack)  POST /card {email, product} (any product, by card, from anywhere: KES, or USD for K3 Global)
//         GET /status?id=  POST /paystack-webhook  GET /health
//         POST /login  GET /inbox  POST /join  POST /send   (K3 Messages)
//         GET /brands (public, verified only)  GET /seats  POST /brand (K3 Global members)
//         POST /global-request (K3 Global by bank wire)
//         POST /invite  GET /invite-open  POST /invite-ask  POST /chama-join  POST /admin-invites  /admin-seats  /admin-seat-issue  /admin-shield
//         POST /admin-threads  /admin-thread  /admin-reply  /admin-requests  /admin-grant   (you, with the Boma passphrase)
//         POST /toa-state  /toa-set  /toa  /toa-banks  /toa-bank-set  /proof  /admin-pledges   (Toa: the box's only exit — Boma passphrase AND your Toa key)
// Secret needed: PAYSTACK_SECRET_KEY (sk_test_... to test, sk_live_... for real money)
// Optional: TOA_PHONE (the one M-Pesa number Toa can pay; default 254759610468)
import { createClient } from "npm:@supabase/supabase-js@2";

const env = (k: string, d = "") => Deno.env.get(k) ?? d;
const PS = "https://api.paystack.co";
const KEY = () => env("PAYSTACK_SECRET_KEY");
const AMOUNT = Number(env("AMOUNT", "1"));
const TOA_PHONE = env("TOA_PHONE", "254759610468");
// What each payment buys. The SERVER sets the price; the page only names the product.
const PRODUCTS: Record<string, { prefix: string; amount: number; days: number | null; currency: string }> = {
  join: { prefix: "K3", amount: AMOUNT, days: null, currency: "KES" },
  global: { prefix: "GL", amount: Number(env("GLOBAL_USD", "1000000")), days: null, currency: "USD" }, // K3 Global: outside Kenya, by card
  realestates: { prefix: "RE", amount: 1500, days: null, currency: "KES" },
  bc: { prefix: "BC", amount: 6000, days: 30, currency: "KES" },
  rentpay: { prefix: "RP", amount: 35000, days: 30, currency: "KES" },
  chama: { prefix: "CH", amount: 2000, days: null, currency: "KES" }, // a chama seat, one time. K3 members may pledge it: due when the chama earns its green tick.
  earner: { prefix: "ER", amount: 3500, days: 30, currency: "KES" },  // every earner, after 3 free months
  premium: { prefix: "PR", amount: 5000, days: 30, currency: "KES" }, // Premium earner: KSh 2,500 the K3nyan, KSh 2,500 runs K3
  later: { prefix: "PL", amount: 200, days: 30, currency: "KES" },    // pay-later earners: KSh 200 upfront each month, the rest a loan in Boma
  polaris_pro: { prefix: "PP", amount: 1500, days: 30, currency: "KES" }, // Polaris Pro recorder
};
const MEMBER = new Set(["join", "global"]); // products that open a K3 inbox
const ALLOW = env("ALLOW_ORIGIN", "https://k3nya.com").split(",");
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
async function welcome(phone: string, code: string, receipt: string, product = "join") {
  const { data: u } = await db.from("k3_users").select("code").eq("phone", phone).maybeSingle();
  if (u) return u.code; // already a member: keep their first key
  await db.from("k3_users").insert({ phone, code });
  await db.from("k3_messages").insert({ phone, from_k3: true, kind: "key",
    body: `✓ ${product === "global" ? "$" + PRODUCTS.global.amount.toLocaleString("en-US") + " (K3 Global)" : "KSh 1"} received · ref ${receipt}\nYour K3 key: ${code}\nPress Join to speak to the K3nyan.` });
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

function phone254(p: string) {
  p = String(p ?? "").replace(/\D/g, "");
  if (/^0[17]\d{8}$/.test(p)) return "254" + p.slice(1);
  if (/^254[17]\d{8}$/.test(p)) return p;
  return null;
}
// who someone is: a Kenyan M-Pesa number, or an email for K3 Global
function ident(x: string) {
  const p = phone254(x);
  if (p) return p;
  const e = String(x ?? "").trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e) && e.length <= 120 ? e : null;
}

const ps = (path: string, init: RequestInit = {}) =>
  fetch(PS + path, { ...init, headers: { Authorization: "Bearer " + KEY(), "Content-Type": "application/json" } })
    .then((r) => r.json()).catch(() => ({}));

// Ask Paystack directly whether this payment really succeeded; make the key only then.
async function settle(ref: string) {
  const { data: row } = await db.from("k3_payments").select("phone,product,status,created_at").eq("id", ref).maybeSingle();
  if (!row) return;
  // A check that died half-way leaves the row on "settling" for ever. After 3 minutes, check it again.
  if (row.status === "settling" && Date.now() - new Date(row.created_at).getTime() > 180000) {
    await db.from("k3_payments").update({ status: "waiting" }).eq("id", ref).eq("status", "settling");
    row.status = "waiting";
  }
  if (row.status !== "waiting") return;
  const v = await ps("/transaction/verify/" + encodeURIComponent(ref));
  const t = v?.data;
  if (!t) return;
  const product = row.product ?? "join";
  const prod = PRODUCTS[product] ?? PRODUCTS.join;
  if (t.status === "success") {
    if (t.currency !== prod.currency || Number(t.amount) < prod.amount * 100) {
      await db.from("k3_payments").update({ status: "failed", reason: "Paid less than the price", done_at: new Date().toISOString() }).eq("id", ref).eq("status", "waiting");
      return;
    }
    // claim it once, so two checks at the same moment can't make two keys
    const { data: claim } = await db.from("k3_payments").update({ status: "settling" }).eq("id", ref).eq("status", "waiting").select("id");
    if (!claim || !claim.length) return;
    const receipt = String(t.receipt_number || t.reference || ref).toUpperCase();
    const fresh = makeCode(prod.prefix);
    const key = MEMBER.has(product) ? await welcome(row.phone, fresh, receipt, product) : fresh;
    if (product === "global") { // K3 Global = verified: the platinum-gold tick, numbered in the order they were earned
      const { data: g } = await db.from("k3_users").update({ tier: "global", verified_at: new Date().toISOString() }).eq("phone", row.phone).select("seat").maybeSingle();
      if (g?.seat) await db.from("k3_messages").insert({ phone: row.phone, from_k3: true, body: g.seat === 1
        ? "✅ № 001. The K3nyan's green tick, the only one on K3."
        : `🏅 Platinum-gold tick № ${String(g.seat).padStart(3, "0")}. You're verified on K3 Global. Press "List brand" to appear on k3nya.com/brands.` });
    }
    if (product === "join") await inviteJoined(ref, row.phone);
    { const { data: s } = await db.from("k3_payments").select("seat").eq("id", ref).maybeSingle();
      if (s?.seat) await db.from("k3_seats").update({ status: "paid", pay_ref: ref, paid_at: new Date().toISOString() }).eq("code", s.seat); }
    const expires = prod.days ? new Date(Date.now() + prod.days * 86400000).toISOString() : null;
    // Each payment gets its own code (codes are unique per payment). A returning member keeps their
    // first key in k3_users; /status hands that key back. Reusing it here is what left payments stuck.
    const { error } = await db.from("k3_payments").update({ status: "paid", code: key === fresh ? fresh : makeCode(prod.prefix), receipt, amount: Number(t.amount) / 100, expires_at: expires, done_at: new Date().toISOString() }).eq("id", ref);
    if (error) { // never leave it stuck: put it back so the next check tries again
      console.error("settle", ref, JSON.stringify(error));
      await db.from("k3_payments").update({ status: "waiting" }).eq("id", ref).eq("status", "settling");
    }
  } else if (t.status === "failed" || t.status === "abandoned" || t.status === "reversed") {
    await db.from("k3_payments").update({ status: "failed", reason: t.gateway_response || "Payment not completed", done_at: new Date().toISOString() }).eq("id", ref).eq("status", "waiting");
  }
}
// ---- Invites: who brought whom. The inviter hears about it in their K3 inbox. ----
const mask = (p: string) => /^254\d{9}$/.test(p) ? "0" + p.slice(3, 6) + "···" + p.slice(-3) : p.replace(/(.).+(@.+)/, "$1···$2");
async function note(phone: string, body: string) { await db.from("k3_messages").insert({ phone, from_k3: true, body }); }
async function inviteJoined(ref: string, phone: string) {
  const { data: pay } = await db.from("k3_payments").select("invite").eq("id", ref).maybeSingle();
  const t = pay?.invite; if (!t) return;
  const { data: inv } = await db.from("k3_invites").select("id,inviter,name,status").eq("id", t).maybeSingle();
  if (!inv || inv.status === "joined" || inv.inviter === phone) return;
  await db.from("k3_invites").update({ status: "joined", invitee: phone, joined_at: new Date().toISOString() }).eq("id", t);
  await note(inv.inviter, `🎉 ${inv.name || mask(phone)} joined K3 from your invite. Thank you for growing K3.`);
}
async function hmac512(key: string, body: string) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-512" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(body));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, "0")).join("");
}

// ---- Toa: the box's only exit. Pays out of the Paystack balance to ONE number: yours. ----
async function sha256(s: string) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}
async function toaSet() {
  const { data } = await db.from("app_secrets").select("v").eq("k", "toa").maybeSingle();
  return data?.v ?? null;
}
// Both locks: the Boma passphrase (you or an operator) AND the Toa key (only you; stored only as a hash).
async function toaOk(secret: unknown, key: unknown) {
  if (!await isAdmin(secret) || typeof key !== "string" || key.length < 12) return false;
  const h = await toaSet();
  return !!h && h === await sha256("toa:" + key);
}
async function kesBalance() {
  const b = await ps("/balance");
  const k = (b?.data ?? []).find((x: { currency: string }) => x.currency === "KES");
  return k ? Number(k.balance) / 100 : null;
}
async function toaRecipient() {
  const { data } = await db.from("app_secrets").select("v").eq("k", "toa_recipient").maybeSingle();
  if (data?.v) return data.v;
  const r = await ps("/transferrecipient", { method: "POST", body: JSON.stringify({
    type: "mobile_money", name: "Alvin Mutuma", account_number: "0" + TOA_PHONE.slice(3), bank_code: "MPESA", currency: "KES",
  }) });
  const code = r?.data?.recipient_code;
  if (!code) throw new Error(r?.message || "Paystack would not save your M-Pesa number as a payout number.");
  await db.from("app_secrets").upsert({ k: "toa_recipient", v: code });
  return code;
}
// Toa to a bank: one account, in the K3nyan's own name, saved behind the Toa key (Paystack type "kepss")
async function toaBank(): Promise<{ code: string; name: string; last4: string } | null> {
  const { data } = await db.from("app_secrets").select("v").eq("k", "toa_bank").maybeSingle();
  try { return data?.v ? JSON.parse(data.v) : null; } catch { return null; }
}
const masked = () => "0" + TOA_PHONE.slice(3, 6) + "···" + TOA_PHONE.slice(-3);

Deno.serve(async (req) => {
  const path = new URL(req.url).pathname.replace(/\/+$/, "");
  const route = path.slice(path.lastIndexOf("/") + 1);
  try {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });

    // 1. The page asks for a payment: Paystack sends the M-Pesa prompt to the phone
    if (req.method === "POST" && route === "stk") {
      if (!KEY()) return json(req, 503, { error: "K3 Pay is not switched on yet." });
      const b = await req.json().catch(() => ({}));
      const p = phone254(b.phone);
      if (!p) return json(req, 400, { error: "Enter a Safaricom number like 0712345678" });
      const want = String(b.product ?? "join");
      const product = PRODUCTS[want] && PRODUCTS[want].currency === "KES" ? want : "join"; // M-Pesa is KES only
      const price = PRODUCTS[product].amount; // never taken from the page
      if (product === "join") {
        const { data: m } = await db.from("k3_users").select("phone").eq("phone", p).maybeSingle();
        if (m) return json(req, 409, { already: true, error: "You're already in K3. You paid your KSh 1 once. Sign in with your number and your K3 key or M-Pesa code." });
      }
      const j = await ps("/charge", { method: "POST", body: JSON.stringify({
        email: p + "@k3nya.com", amount: price * 100, currency: "KES",
        mobile_money: { phone: "+" + p, provider: "mpesa" },
        metadata: { product, phone: p, invite: String(b.invite ?? "").slice(0, 40) || null },
      }) });
      console.log("paystack charge", JSON.stringify(j));
      const d = j?.data ?? {};
      const ref = d.reference;
      if (!j.status || !ref || d.status === "failed") {
        const why = d.gateway_response || d.message || d.display_text || j.message || "M-Pesa did not accept the request";
        return json(req, 502, { error: why === "Charge attempted" ? "Paystack could not start the M-Pesa prompt. In test mode this is expected." : why });
      }
      await db.from("k3_payments").insert({ id: ref, phone: p, amount: price, product, invite: String(b.invite ?? "").slice(0, 40) || null });
      return json(req, 200, { id: ref, message: j.data.display_text });
    }

    // 1b. Global: anyone, anywhere, pays any K3 product by card on Paystack's checkout page.
    //     KES products are charged in KES (any Visa/Mastercard works); K3 Global in USD.
    if (req.method === "POST" && route === "card") {
      if (!KEY()) return json(req, 503, { error: "K3 Pay is not switched on yet." });
      const b = await req.json().catch(() => ({}));
      const email = ident(b.email);
      if (!email || !email.includes("@")) return json(req, 400, { error: "Enter a valid email address" });
      const want = String(b.product ?? "global");
      const product = PRODUCTS[want] ? want : "global";
      const prod = PRODUCTS[product]; // price set here, never by the page
      if (product === "join") {
        const { data: m } = await db.from("k3_users").select("phone").eq("phone", email).maybeSingle();
        if (m) return json(req, 409, { already: true, error: "You're already in K3. Sign in with your email and your K3 key." });
      }
      const j = await ps("/transaction/initialize", { method: "POST", body: JSON.stringify({
        email, amount: prod.amount * 100, currency: prod.currency, channels: ["card"],
        callback_url: "https://k3nya.com/join/", metadata: { product, invite: String(b.invite ?? "").slice(0, 40) || null },
      }) });
      console.log("paystack init", JSON.stringify(j));
      const ref = j?.data?.reference, url = j?.data?.authorization_url;
      if (!j.status || !ref || !url) {
        const m = String(j.message || "");
        return json(req, 502, { error: /currency/i.test(m) ? prod.currency + " card payments aren't switched on for K3 yet. Try again soon." : m || "Card checkout is unavailable. Try again." });
      }
      await db.from("k3_payments").insert({ id: ref, phone: email, amount: prod.amount, product, invite: String(b.invite ?? "").slice(0, 40) || null });
      return json(req, 200, { id: ref, url, currency: prod.currency, amount: prod.amount });
    }

    // 2. Paystack tells us something happened (signed with your secret key)
    if (req.method === "POST" && route === "paystack-webhook") {
      const raw = await req.text();
      const sig = req.headers.get("x-paystack-signature") ?? "";
      if (KEY() && sig === await hmac512(KEY(), raw)) {
        const ev = JSON.parse(raw);
        const ref = String(ev?.data?.reference ?? "");
        if (String(ev?.event ?? "").startsWith("transfer.") && ref.startsWith("toa_")) {
          const st = ev.event === "transfer.success" ? "landed" : ev.event === "transfer.failed" ? "failed" : ev.event === "transfer.reversed" ? "reversed" : null;
          if (st) await db.from("k3_toa").update({ status: st, reason: ev.data.reason ?? null, done_at: new Date().toISOString() }).eq("id", ref);
        } else if (ref) await settle(ref);
      }
      return new Response("ok");
    }

    // 4. Sign in: phone + key (from the page) or phone + M-Pesa receipt (paid from the menu)
    if (req.method === "POST" && route === "login") {
      const b = await req.json().catch(() => ({}));
      const p = ident(b.phone);
      if (!p) return json(req, 400, { error: "Enter your M-Pesa number or your K3 Global email" });
      const { data: u } = await db.from("k3_users").select("code").eq("phone", p).maybeSingle();
      let ok = !!u && typeof b.code === "string" && b.code.trim().toUpperCase() === u.code;
      if (!ok && u && typeof b.receipt === "string" && b.receipt.trim()) {
        const { data: pr } = await db.from("k3_payments").select("id").eq("phone", p).eq("status", "paid").eq("receipt", b.receipt.trim().toUpperCase()).maybeSingle();
        ok = !!pr;
      }
      if (!ok) return json(req, 401, { error: "We couldn't match that. Check your number and the key." });
      const token = hex(32);
      await db.from("k3_sessions").insert({ token, phone: p });
      return json(req, 200, { token, code: u!.code });
    }
    // 5. Inbox and sending (needs the session token)
    if (route === "inbox" && req.method === "GET") {
      const p = await who(req); if (!p) return json(req, 401, { error: "Sign in again" });
      const since = Number(new URL(req.url).searchParams.get("since") ?? 0);
      const { data: u } = await db.from("k3_users").select("joined,code,tier,seat").eq("phone", p).maybeSingle();
      const { data } = await db.from("k3_messages").select("id,from_k3,kind,body,created_at").eq("phone", p).gt("id", since).order("id").limit(200);
      let brand = null;
      if (u?.tier === "global") brand = (await db.from("k3_brands").select("name,tagline,link,category,country").eq("phone", p).maybeSingle()).data;
      return json(req, 200, { joined: u?.joined ?? false, code: u?.code, verified: u?.tier === "global", seat: u?.seat ?? null, brand, messages: data ?? [] });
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
    // 5b. Verified brands (K3 Global). Public list: no phones or emails ever leave here.
    if (route === "brands" && req.method === "GET") {
      const { data: bs } = await db.from("k3_brands").select("phone,name,tagline,link,category,country,updated_at").order("updated_at", { ascending: false }).limit(300);
      const phones = (bs ?? []).map((b) => b.phone);
      const { data: us } = phones.length ? await db.from("k3_users").select("phone,seat").eq("tier", "global").in("phone", phones) : { data: [] };
      const seat = new Map((us ?? []).map((x) => [x.phone, x.seat]));
      const { data: tk } = await db.from("app_secrets").select("v").eq("k", "brand_tick").maybeSingle();
      const out = (bs ?? []).filter((b) => seat.has(b.phone)).map(({ phone, ...b }) => ({ ...b, seat: seat.get(phone) ?? null, verified: true, tick: !!tk?.v && tk.v === phone }));
      out.sort((a, b) => (a.seat ?? 1e9) - (b.seat ?? 1e9));
      return json(req, 200, out);
    }
    // how many green ticks exist (so the pages know if № 001 is still open)
    if (route === "seats" && req.method === "GET") {
      const { count } = await db.from("k3_users").select("phone", { count: "exact", head: true }).eq("tier", "global");
      return json(req, 200, { taken: count ?? 0, firstOpen: (count ?? 0) === 0 });
    }
    if (route === "brand" && req.method === "POST") {
      const p = await who(req); if (!p) return json(req, 401, { error: "Sign in again" });
      const { data: u } = await db.from("k3_users").select("tier").eq("phone", p).maybeSingle();
      if (u?.tier !== "global") return json(req, 403, { error: "Brand listings come with K3 Global." });
      const b = await req.json().catch(() => ({}));
      const t = (x: unknown, n: number) => String(x ?? "").trim().slice(0, n);
      const name = t(b.name, 60), tagline = t(b.tagline, 140), category = t(b.category, 40), country = t(b.country, 40);
      let link = t(b.link, 200);
      if (name.length < 2) return json(req, 400, { error: "Add your brand name" });
      if (link && !/^https?:\/\//i.test(link)) link = "https://" + link;
      if (link && !/^https?:\/\/[^\s/$.?#].[^\s]*$/i.test(link)) return json(req, 400, { error: "That link doesn't look right" });
      const { error } = await db.from("k3_brands").upsert({ phone: p, name, tagline, link, category, country, updated_at: new Date().toISOString() });
      if (error) return json(req, 400, { error: "Could not save. Check the details." });
      return json(req, 200, { ok: true });
    }
    // 5c. K3 Global by bank wire: a brand asks; the K3nyan confirms the wire, then grants the key
    if (route === "global-request" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      const email = ident(b.email);
      const t = (x: unknown, n: number) => String(x ?? "").trim().slice(0, n);
      const company = t(b.company, 80), country = t(b.country, 40), note = t(b.note, 500);
      if (!email || !email.includes("@")) return json(req, 400, { error: "Enter a valid email address" });
      if (company.length < 2) return json(req, 400, { error: "Add your company or brand name" });
      const since = new Date(Date.now() - 86400000).toISOString();
      const { count } = await db.from("k3_global_requests").select("id", { count: "exact", head: true }).eq("email", email).gte("created_at", since);
      if ((count ?? 0) >= 3) return json(req, 429, { error: "We already have your request. The K3nyan will be in touch." });
      await db.from("k3_global_requests").insert({ email, company, country, note });
      return json(req, 200, { ok: true });
    }
    // 5d. Invites. A member makes a link for one person; opening, asking and joining are all tracked.
    if (route === "invite" && req.method === "POST") {
      const p = await who(req); if (!p) return json(req, 401, { error: "Sign in again" });
      const b = await req.json().catch(() => ({}));
      const name = String(b.name ?? "").trim().slice(0, 60), contact = String(b.contact ?? "").trim().slice(0, 80);
      const since = new Date(Date.now() - 86400000).toISOString();
      const { count } = await db.from("k3_invites").select("id", { count: "exact", head: true }).eq("inviter", p).gte("created_at", since);
      if ((count ?? 0) >= 100) return json(req, 429, { error: "That's 100 invites today. Try again tomorrow." });
      const id = hex(5);
      await db.from("k3_invites").insert({ id, inviter: p, name: name || null, contact: contact || null });
      return json(req, 200, { id, link: "https://k3nya.com/kitenzi/?i=" + id });
    }
    if (route === "invite-open" && req.method === "GET") {
      const id = new URL(req.url).searchParams.get("i") ?? "";
      const { data: inv } = await db.from("k3_invites").select("inviter,name,status").eq("id", id).maybeSingle();
      if (!inv) return json(req, 404, { error: "This invite link is not valid." });
      if (inv.status === "sent") await db.from("k3_invites").update({ status: "opened", opened_at: new Date().toISOString() }).eq("id", id);
      return json(req, 200, { from: mask(inv.inviter), name: inv.name, joined: inv.status === "joined" });
    }
    // someone with the link asks to be let in; the inviter is told at once
    if (route === "invite-ask" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      const id = String(b.i ?? ""), p = phone254(b.phone), name = String(b.name ?? "").trim().slice(0, 60);
      if (!p || name.length < 2) return json(req, 400, { error: "Add your name and a Safaricom number." });
      const { data: inv } = await db.from("k3_invites").select("inviter,status").eq("id", id).maybeSingle();
      if (!inv) return json(req, 404, { error: "This invite link is not valid." });
      if (inv.status !== "joined") await db.from("k3_invites").update({ status: "asked", invitee: p, asked_name: name }).eq("id", id);
      await note(inv.inviter, `🙋 ${name} (${mask(p)}) opened your K3 invite and asked to join. Help them pay KSh 1 at k3nya.com/join, or call them.`);
      return json(req, 200, { ok: true });
    }
    // a K3 member (joined with KSh 1) takes a chama seat now; the KSh 2,000 joining fee is pledged until the chama is green-ticked
    if (route === "chama-join" && req.method === "POST") {
      const p = await who(req); if (!p) return json(req, 401, { error: "Sign in with your K3 key first." });
      const b = await req.json().catch(() => ({}));
      const want = String(b.chama ?? "").trim().slice(0, 80);
      let { data: ch } = await db.from("k3_chamas").select("id,name").eq("id", want).maybeSingle();
      if (!ch) ch = (await db.from("k3_chamas").select("id,name").ilike("name", want).limit(1).maybeSingle()).data;
      if (!ch) return json(req, 404, { error: "That chama isn't on K3 yet." });
      const { data: was } = await db.from("k3_chama_members").select("status").eq("chama_id", ch.id).eq("phone", p).maybeSingle();
      if (was) return json(req, 200, { ok: true, already: true });
      await db.from("k3_chama_members").insert({ chama_id: ch.id, phone: p, role: "member", status: "pledged", joined_at: new Date().toISOString() });
      await db.from("k3_pledges").insert({ id: "seat-" + hex(6), from_party: p, amount: PRODUCTS.chama.amount, currency: "KES", conditions: `Seat in ${ch.name}. Held as a pledge; due once ${ch.name} earns its green tick. Not money until paid.`, status: "proposed" });
      await note(p, `✓ You have a seat in ${ch.name}. The KSh 2,000 joining fee is a pledge: you pay it only once ${ch.name} earns its green tick.`);
      return json(req, 200, { ok: true, pledged: PRODUCTS.chama.amount });
    }
    // 5e. Private 1-to-1 chats. End-to-end encrypted on the phones: the server only ever holds scrambled text.
    //     It can see who wrote to whom and when, never what was said. No agent reads this.
    if (route === "dm-key" && req.method === "POST") {
      const p = await who(req); if (!p) return json(req, 401, { error: "Sign in with your K3 key" });
      const b = await req.json().catch(() => ({}));
      const pub = b.pub; if (!pub || pub.kty !== "EC" || pub.crv !== "P-256" || pub.d) return json(req, 400, { error: "Bad key" });
      await db.from("k3_dm_keys").upsert({ phone: p, pub: { kty: "EC", crv: "P-256", x: pub.x, y: pub.y }, updated_at: new Date().toISOString() });
      return json(req, 200, { ok: true });
    }
    if (route === "dm-key" && req.method === "GET") {
      const p = await who(req); if (!p) return json(req, 401, { error: "Sign in with your K3 key" });
      const q = phone254(new URL(req.url).searchParams.get("phone") ?? "");
      const { data } = q ? await db.from("k3_dm_keys").select("pub").eq("phone", q).maybeSingle() : { data: null };
      if (!data) return json(req, 404, { error: "They're not on K3 yet. Invite them: KSh 1." });
      return json(req, 200, { pub: data.pub });
    }
    if (route === "dm-send" && req.method === "POST") {
      const p = await who(req); if (!p) return json(req, 401, { error: "Sign in with your K3 key" });
      const b = await req.json().catch(() => ({}));
      const to = phone254(b.to), iv = String(b.iv ?? ""), ct = String(b.ct ?? "");
      if (!to || !/^[A-Za-z0-9+/=]{16}$/.test(iv) || !/^[A-Za-z0-9+/=]{20,12000}$/.test(ct)) return json(req, 400, { error: "Not sent" });
      const since = new Date(Date.now() - 60000).toISOString();
      const { count } = await db.from("k3_dm").select("id", { count: "exact", head: true }).eq("sender", p).gte("at", since);
      if ((count ?? 0) >= 60) return json(req, 429, { error: "Slow down a little." });
      await db.from("k3_dm").insert({ sender: p, recipient: to, iv, ct });
      return json(req, 200, { ok: true });
    }
    if (route === "dm-inbox" && req.method === "GET") {
      const p = await who(req); if (!p) return json(req, 401, { error: "Sign in with your K3 key" });
      const since = Number(new URL(req.url).searchParams.get("since") ?? 0);
      const { data } = await db.from("k3_dm").select("id,sender,recipient,iv,ct,at").or(`recipient.eq.${p},sender.eq.${p}`).gt("id", since).order("id").limit(300);
      return json(req, 200, { messages: (data ?? []).map((m) => ({ id: m.id, from: m.sender, mine: m.sender === p, iv: m.iv, ct: m.ct, at: m.at })) });
    }
    // 6. You, from Boma (Boma passphrase)
    // the brand green tick: you give it to the best brand, and move it when a better one comes
    if (route === "admin-brand-tick" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      if (!await isAdmin(b.secret)) return json(req, 403, { error: "unauthorized" });
      if (typeof b.phone === "string") {
        if (b.phone) await db.from("app_secrets").upsert({ k: "brand_tick", v: b.phone });
        else await db.from("app_secrets").delete().eq("k", "brand_tick");
      }
      const { data: bs } = await db.from("k3_brands").select("phone,name,category,country").order("name");
      const { data: tk } = await db.from("app_secrets").select("v").eq("k", "brand_tick").maybeSingle();
      return json(req, 200, { holder: tk?.v ?? null, brands: bs ?? [] });
    }
    // Seats: priced ahead, issued from Boma. Counted as money only once Paystack confirms.
    if (route === "admin-seats" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      if (!await isAdmin(b.secret)) return json(req, 403, { error: "unauthorized" });
      const out: Record<string, Record<string, number>> = {};
      for (const pr of ["polaris_pro", "earner", "premium", "chama"]) {
        out[pr] = {};
        for (const st of ["open", "issued", "paid"]) {
          const { count } = await db.from("k3_seats").select("code", { count: "exact", head: true }).eq("product", pr).eq("status", st);
          out[pr][st] = count ?? 0;
        }
      }
      const { data: recent } = await db.from("k3_seats").select("code,product,price,per,status,issued_to,issued_at,paid_at").neq("status", "open").order("issued_at", { ascending: false }).limit(50);
      return json(req, 200, { counts: out, recent: recent ?? [] });
    }
    // issue the next open seat to a number: Paystack sends them the M-Pesa prompt for that seat's price
    if (route === "admin-seat-issue" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      if (!await isAdmin(b.secret)) return json(req, 403, { error: "unauthorized" });
      if (!KEY()) return json(req, 503, { error: "K3 Pay is not switched on yet." });
      const p = phone254(b.phone), product = String(b.product ?? "");
      if (!p || !PRODUCTS[product] || !["polaris_pro", "earner", "premium", "chama"].includes(product)) return json(req, 400, { error: "Pick a product and type a Safaricom number." });
      const { data: seat } = await db.from("k3_seats").select("code,price").eq("product", product).eq("status", "open").order("code").limit(1).maybeSingle();
      if (!seat) return json(req, 409, { error: "No open seats left for this product." });
      await db.from("k3_seats").update({ status: "issued", issued_to: p, issued_at: new Date().toISOString() }).eq("code", seat.code).eq("status", "open");
      const j = await ps("/charge", { method: "POST", body: JSON.stringify({ email: p + "@k3nya.com", amount: PRODUCTS[product].amount * 100, currency: "KES", mobile_money: { phone: "+" + p, provider: "mpesa" }, metadata: { product, phone: p, seat: seat.code } }) });
      const ref = j?.data?.reference;
      if (!j.status || !ref || j?.data?.status === "failed") return json(req, 502, { error: j?.data?.gateway_response || j.message || "M-Pesa did not accept the request", seat: seat.code });
      await db.from("k3_payments").insert({ id: ref, phone: p, amount: PRODUCTS[product].amount, product, seat: seat.code });
      return json(req, 200, { ok: true, seat: seat.code, ref, note: "Prompt sent. The seat counts as paid only when Paystack confirms." });
    }
    // Shield: your own books against Paystack's, so you never rely on one side's word
    if (route === "admin-shield" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      if (!await isAdmin(b.secret)) return json(req, 403, { error: "unauthorized" });
      const { data: mine } = await db.from("k3_payments").select("amount,product").eq("status", "paid").not("id", "like", "wire_%");
      const ours = (mine ?? []).filter((r) => PRODUCTS[r.product]?.currency !== "USD").reduce((a, r) => a + Number(r.amount || 0), 0);
      const tot = KEY() ? await ps("/transaction/totals") : {};
      const kes = (tot?.data?.total_volume_by_currency ?? []).find((x: { currency: string }) => x.currency === "KES");
      const st = KEY() ? await ps("/settlement?perPage=5") : {};
      const { data: out } = await db.from("k3_toa").select("amount").eq("status", "landed");
      return json(req, 200, {
        ours_kes: ours, paystack_kes: kes ? Number(kes.amount) / 100 : null, balance_kes: KEY() ? await kesBalance() : null,
        toa_out_kes: (out ?? []).reduce((a, r) => a + Number(r.amount || 0), 0),
        settlements: (st?.data ?? []).map((s: { total_amount: number; status: string; settlement_date: string }) => ({ amount: Number(s.total_amount) / 100, status: s.status, date: s.settlement_date })),
        live: KEY().startsWith("sk_live"),
      });
    }
    if (route === "admin-invites" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      if (!await isAdmin(b.secret)) return json(req, 403, { error: "unauthorized" });
      const { data } = await db.from("k3_invites").select("*").order("created_at", { ascending: false }).limit(1000);
      return json(req, 200, data ?? []);
    }
    if (route === "admin-requests" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      if (!await isAdmin(b.secret)) return json(req, 403, { error: "unauthorized" });
      const { data } = await db.from("k3_global_requests").select("*").order("id", { ascending: false }).limit(200);
      return json(req, 200, data ?? []);
    }
    // the wire has landed in the bank: issue the key and the numbered green tick
    if (route === "admin-grant" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      if (!await isAdmin(b.secret)) return json(req, 403, { error: "unauthorized" });
      const email = ident(b.email);
      const ref = String(b.reference ?? "").trim().toUpperCase().slice(0, 60);
      if (!email || !email.includes("@")) return json(req, 400, { error: "Enter the buyer's email" });
      if (ref.length < 4) return json(req, 400, { error: "Enter the bank wire reference" });
      const { data: dup } = await db.from("k3_payments").select("id").eq("receipt", ref).maybeSingle();
      if (dup) return json(req, 409, { error: "That wire reference was already used" });
      // your own cap: money typed by hand can never pass 2,000,000 in total (the database enforces it too)
      const { data: hand } = await db.from("k3_payments").select("amount").like("id", "wire_%");
      const handTotal = (hand ?? []).reduce((s, r) => s + Number(r.amount || 0), 0);
      if (handTotal + PRODUCTS.global.amount > 2000000) return json(req, 409, { error: `Cap reached: money typed by hand can't pass 2,000,000 in total. It's at ${handTotal.toLocaleString("en-US")} now.` });
      const code = await welcome(email, makeCode("GL"), ref, "global");
      const { data: g } = await db.from("k3_users").update({ tier: "global", verified_at: new Date().toISOString() }).eq("phone", email).select("seat").maybeSingle();
      await db.from("k3_payments").insert({ id: "wire_" + hex(8), phone: email, amount: PRODUCTS.global.amount, product: "global", status: "paid", receipt: ref, code, done_at: new Date().toISOString() });
      if (g?.seat) await db.from("k3_messages").insert({ phone: email, from_k3: true, body: g.seat === 1
        ? "✅ № 001. The K3nyan's green tick, the only one on K3."
        : `🏅 Platinum-gold tick № ${String(g.seat).padStart(3, "0")}. You're verified on K3 Global.` });
      await db.from("k3_global_requests").update({ status: "granted" }).eq("email", email);
      return json(req, 200, { ok: true, key: code, seat: g?.seat ?? null });
    }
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

    // 7. Toa — the only way money leaves the box
    if (route === "toa-state" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      if (!await isAdmin(b.secret)) return json(req, 403, { error: "unauthorized" });
      const { data: sent } = await db.from("k3_toa").select("id,amount,to_phone,status,reason,created_at,done_at").order("created_at", { ascending: false }).limit(50);
      const bk = await toaBank();
      return json(req, 200, { keySet: !!await toaSet(), to: masked(), bank: bk ? { name: bk.name, last4: bk.last4 } : null, live: KEY().startsWith("sk_live"), balance: KEY() ? await kesBalance() : null, sent: sent ?? [] });
    }
    // set the Toa key once. After that it can only be changed in the database, by you.
    if (route === "toa-set" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      if (!await isAdmin(b.secret)) return json(req, 403, { error: "unauthorized" });
      if (await toaSet()) return json(req, 409, { error: "Your Toa key is already set. It can't be changed from here." });
      const k = String(b.key ?? "");
      if (k.length < 12) return json(req, 400, { error: "Make the key at least 12 characters." });
      await db.from("app_secrets").insert({ k: "toa", v: await sha256("toa:" + k) });
      return json(req, 200, { ok: true });
    }
    // Kenyan banks Paystack can pay out to
    if (route === "toa-banks" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      if (!await isAdmin(b.secret)) return json(req, 403, { error: "unauthorized" });
      const r = await ps("/bank?country=kenya&currency=KES&type=kepss&perPage=200");
      return json(req, 200, (r?.data ?? []).map((x: { name: string; code: string }) => ({ name: x.name, code: x.code })));
    }
    // save the one bank account Toa may pay. Needs the Toa key. Name is fixed: the account must be yours.
    if (route === "toa-bank-set" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      if (!await toaOk(b.secret, b.key)) return json(req, 403, { error: "That Toa key is wrong." });
      const acct = String(b.account ?? "").replace(/\s/g, ""), code = String(b.bank_code ?? ""), name = String(b.bank_name ?? "").slice(0, 80);
      if (!/^\d{6,20}$/.test(acct) || !code) return json(req, 400, { error: "Pick your bank and type the account number." });
      const r = await ps("/transferrecipient", { method: "POST", body: JSON.stringify({ type: "kepss", name: "Alvin Mutuma", account_number: acct, bank_code: code, currency: "KES" }) });
      const rc = r?.data?.recipient_code;
      if (!rc) return json(req, 502, { error: r?.message || "Paystack would not save that bank account." });
      await db.from("app_secrets").upsert({ k: "toa_bank", v: JSON.stringify({ code: rc, name, last4: acct.slice(-4) }) });
      return json(req, 200, { ok: true, bank: { name, last4: acct.slice(-4) } });
    }
    // the feed: ask Paystack, live, what it says about one payment
    if (route === "proof" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      if (!await isAdmin(b.secret)) return json(req, 403, { error: "unauthorized" });
      const ref = String(b.id ?? "");
      if (ref.startsWith("wire_")) return json(req, 200, { provider: "none", note: "Typed into Boma by hand. No payment provider has confirmed it." });
      const v = await ps("/transaction/verify/" + encodeURIComponent(ref));
      const t = v?.data;
      if (!t) return json(req, 200, { provider: "paystack", found: false, note: v?.message || "Paystack has no record of this reference." });
      return json(req, 200, { provider: "paystack", found: true, status: t.status, amount: Number(t.amount) / 100, currency: t.currency, channel: t.channel, paid_at: t.paid_at, receipt: t.receipt_number ?? null, reference: t.reference, says: t.gateway_response, live: KEY().startsWith("sk_live") });
    }
    // promises and hand grants: listed apart, never counted as money
    if (route === "admin-pledges" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      if (!await isAdmin(b.secret)) return json(req, 403, { error: "unauthorized" });
      const { data } = await db.from("k3_pledges").select("*").order("created_at", { ascending: false });
      return json(req, 200, data ?? []);
    }
    if (route === "toa" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      if (!await toaOk(b.secret, b.key)) return json(req, 403, { error: "That Toa key is wrong." });
      if (!KEY()) return json(req, 503, { error: "K3 Pay is not switched on yet." });
      const amount = Math.floor(Number(b.amount));
      if (!(amount >= 1)) return json(req, 400, { error: "Enter how many shillings to take out." });
      const bal = await kesBalance();
      if (bal === null) return json(req, 502, { error: "Paystack didn't share your balance. Try again." });
      if (amount > bal) return json(req, 400, { error: `Only KSh ${bal.toLocaleString("en-KE")} is in your Paystack balance.` });
      const toBank = b.to === "bank", bk = toBank ? await toaBank() : null;
      if (toBank && !bk) return json(req, 400, { error: "Save your bank account first." });
      const recipient = toBank ? bk!.code : await toaRecipient();
      const id = "toa_" + hex(10);
      await db.from("k3_toa").insert({ id, amount, to_phone: toBank ? `bank:${bk!.name} ···${bk!.last4}` : TOA_PHONE, status: "sending" });
      const t = await ps("/transfer", { method: "POST", body: JSON.stringify({ source: "balance", amount: amount * 100, recipient, currency: "KES", reason: "Toa from Boma", reference: id }) });
      console.log("paystack transfer", JSON.stringify(t));
      const st = t?.data?.status;
      if (!t.status || !st) {
        await db.from("k3_toa").update({ status: "failed", reason: t.message ?? "Paystack refused", done_at: new Date().toISOString() }).eq("id", id);
        return json(req, 502, { error: t.message || "Paystack refused the payout." });
      }
      if (st === "otp") {
        await db.from("k3_toa").update({ status: "failed", reason: "Paystack wants an OTP for each payout" }).eq("id", id);
        return json(req, 409, { error: "Paystack asks for an OTP on every payout. Turn that off in Paystack: Settings, then Preferences, then Transfers." });
      }
      await db.from("k3_toa").update({ status: st === "success" ? "landed" : "sending", transfer_code: t.data.transfer_code ?? null }).eq("id", id);
      return json(req, 200, { ok: true, id, status: st, to: toBank ? `${bk!.name} ···${bk!.last4}` : masked() });
    }

    // 3. The page checks the result (and we double-check with Paystack)
    if (req.method === "GET" && route === "status") {
      const id = new URL(req.url).searchParams.get("id") ?? "";
      await settle(id);
      const { data } = await db.from("k3_payments").select("status,receipt,reason,code,product,expires_at,phone").eq("id", id).maybeSingle();
      if (!data) return json(req, 404, { status: "unknown" });
      if (data.status === "paid" && MEMBER.has(data.product)) { // members always get back their own K3 key
        const { data: u } = await db.from("k3_users").select("code").eq("phone", data.phone).maybeSingle();
        if (u?.code) data.code = u.code;
      }
      const { phone: _p, ...out } = data;
      return json(req, 200, out);
    }

    if (route === "health" || route === "k3pay") return json(req, 200, { ok: true, provider: "paystack", mode: KEY().startsWith("sk_live") ? "live" : KEY() ? "test" : "off", keys: !!KEY() });
    return json(req, 404, { error: "not found" });
  } catch (e) {
    console.error(e);
    return json(req, 500, { error: e instanceof Error ? e.message : "Server error. Try again." });
  }
});
