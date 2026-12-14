// k3payapp: the K3 Pay app's own small server. Every tap and every "tell me when" lands here, so Volt sees them.
// It never moves money: payments go through k3pay as before.
// Routes: POST /tap {path}   POST /want {what, phone}   GET /check?code=   (public)
//         K3 Pay for apps: POST /app-product (member)  GET /app-products (member)  GET /app?id= (public)
//                          POST /charge {product, phone}  GET /verify?ref=   (public; the price always comes from here)
import { createClient } from "npm:@supabase/supabase-js@2";

const env = (k: string, d = "") => Deno.env.get(k) ?? d;
const ALLOW = [...env("ALLOW_ORIGIN", "").split(","), "https://k3nya.com"].map((s) => s.trim()).filter(Boolean);
const db = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"));
const KEY = () => env("PAYSTACK_SECRET_KEY");
const hex = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, "0")).join("");
const WANTS = ["branches", "loans", "global_receive"];
const NAMES: Record<string, string> = { join: "Joined K3", bc: "K3 Business Club", polaris_pro: "Polaris Pro", chama: "Chama seat", deal: "A deal", rentpay: "PayRent", realestates: "Real estates", earner: "Earner", premium: "Premium earner", later: "Pay-later earner", global: "K3 Global" };

const cors = (req: Request): Record<string, string> => {
  const o = req.headers.get("origin") ?? "";
  return ALLOW.includes(o) || ALLOW.includes("*") ? { "Access-Control-Allow-Origin": o, "Access-Control-Allow-Headers": "content-type, authorization", "Access-Control-Allow-Methods": "GET,POST,OPTIONS" } : {};
};
const json = (req: Request, code: number, obj: unknown) => new Response(JSON.stringify(obj), { status: code, headers: { "Content-Type": "application/json", ...cors(req) } });
const phone254 = (p: unknown) => { const s = String(p ?? "").replace(/\D/g, ""); if (/^0[17]\d{8}$/.test(s)) return "254" + s.slice(1); if (/^254[17]\d{8}$/.test(s)) return s; return null; };
const mask = (p: string) => /^254\d{9}$/.test(p) ? "0" + p.slice(3, 6) + "···" + p.slice(-3) : "a K3 member";
async function who(req: Request) {
  const t = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!t) return null;
  const { data } = await db.from("k3_sessions").select("phone").eq("token", t).maybeSingle();
  return data?.phone ?? null;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
  const url = new URL(req.url);
  const route = url.pathname.replace(/\/+$/, "").split("/").pop();
  try {
    if (route === "tap" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      const path = String(b.path ?? "").replace(/[^a-z0-9_/\-]/gi, "").slice(0, 60);
      if (!path) return json(req, 400, { error: "no path" });
      await db.from("k3_pay_taps").insert({ path, phone: await who(req) });
      return json(req, 200, { ok: true });
    }
    if (route === "want" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      const what = String(b.what ?? ""), p = phone254(b.phone) ?? await who(req);
      if (!WANTS.includes(what)) return json(req, 400, { error: "Unknown." });
      if (!p) return json(req, 400, { error: "Enter your Safaricom number, like 0712345678." });
      await db.from("k3_pay_wants").upsert({ what, phone: p }, { onConflict: "what,phone", ignoreDuplicates: true });
      return json(req, 200, { ok: true });
    }
    // Green ticks: anyone can check whether a payment really reached K3, by its M-Pesa code or K3 code
    if (route === "check" && req.method === "GET") {
      const code = String(url.searchParams.get("code") ?? "").trim().toUpperCase().replace(/[^A-Z0-9_-]/g, "");
      if (code.length < 6 || code.length > 40) return json(req, 400, { error: "Type the M-Pesa code from the message, like UL4XK7P2QA." });
      const { data } = await db.from("k3_payments").select("id,amount,status,product,phone,receipt,code,done_at,created_at")
        .or(`receipt.eq.${code},code.eq.${code}`).not("id", "like", "wire_%").limit(1);
      const t = data?.[0];
      if (!t) return json(req, 200, { found: false });
      // its link in K3's proof chain: a public fingerprint anyone can recheck
      const { data: link } = await db.from("k3_chain").select("seq,hash").eq("kind", "payment").in("ref", [t.receipt, t.id].filter(Boolean)).limit(1);
      return json(req, 200, { found: true, paid: t.status === "paid", amount: Number(t.amount), what: NAMES[t.product] ?? "K3", from: mask(t.phone), at: t.done_at || t.created_at,
        link: link?.[0] ? { n: link[0].seq, hash: link[0].hash } : null });
    }
    // ---------- K3 Pay for apps ----------
    if (route === "app-product" && req.method === "POST") {
      const me = await who(req); if (!me) return json(req, 401, { error: "Join K3 first (KSh 1, once), then set up selling." });
      const b = await req.json().catch(() => ({}));
      const app = String(b.app ?? "").trim().slice(0, 40), name = String(b.name ?? "").trim().slice(0, 60), price = Math.round(Number(b.price));
      const next = String(b.next ?? "").trim();
      if (app.length < 2 || name.length < 2) return json(req, 400, { error: "Add your app's name and what you sell." });
      if (!(price >= 10 && price <= 50000)) return json(req, 400, { error: "The price must be between KSh 10 and KSh 50,000 for now." });
      if (next && !/^https:\/\/k3nya\.com\//.test(next)) return json(req, 400, { error: "The page after payment must be on k3nya.com for now." });
      const id = "ap_" + hex(4);
      const { error } = await db.from("k3_app_products").insert({ id, owner: me, app, name, price, next_url: next || null });
      if (error) return json(req, 500, { error: "Couldn't save. Try again." });
      return json(req, 200, { id });
    }
    if (route === "app-products" && req.method === "GET") {
      const me = await who(req); if (!me) return json(req, 401, { error: "Sign in to K3." });
      const { data: ps } = await db.from("k3_app_products").select("id,app,name,price,next_url,active,created_at").eq("owner", me).order("created_at", { ascending: false });
      const out = [];
      for (const a of ps ?? []) {
        const { data: sales } = await db.from("k3_payments").select("amount").eq("product", "app:" + a.id).eq("status", "paid");
        const sold = (sales ?? []).reduce((x, y) => x + Number(y.amount), 0);
        out.push({ ...a, sales: (sales ?? []).length, sold, yours: sold - Math.round(sold * 0.02) });
      }
      return json(req, 200, out);
    }
    if (route === "app" && req.method === "GET") {
      const { data: a } = await db.from("k3_app_products").select("id,app,name,price,next_url,active").eq("id", String(url.searchParams.get("id") ?? "")).maybeSingle();
      if (!a || !a.active) return json(req, 404, { error: "This payment button isn't set up." });
      return json(req, 200, a);
    }
    if (route === "charge" && req.method === "POST") {
      if (!KEY()) return json(req, 503, { error: "K3 Pay is not switched on yet." });
      const b = await req.json().catch(() => ({}));
      const p = phone254(b.phone); if (!p) return json(req, 400, { error: "Enter a Safaricom number like 0712345678." });
      const { data: a } = await db.from("k3_app_products").select("id,app,name,price,active").eq("id", String(b.product ?? "")).maybeSingle();
      if (!a || !a.active) return json(req, 404, { error: "This payment button isn't set up." });
      const r = await fetch("https://api.paystack.co/charge", { method: "POST", headers: { Authorization: "Bearer " + KEY(), "Content-Type": "application/json" },
        body: JSON.stringify({ email: p + "@k3nya.com", amount: a.price * 100, currency: "KES", mobile_money: { phone: "+" + p, provider: "mpesa" }, metadata: { product: "app:" + a.id, app: a.app } }) }).then((x) => x.json()).catch(() => ({}));
      const ref = r?.data?.reference;
      if (!r.status || !ref || r?.data?.status === "failed") return json(req, 502, { error: r?.data?.gateway_response || r.message || "M-Pesa did not accept the request." });
      await db.from("k3_payments").insert({ id: ref, phone: p, amount: a.price, product: "app:" + a.id });
      return json(req, 200, { id: ref, amount: a.price, message: r?.data?.display_text || "Check your phone and enter your M-Pesa PIN." });
    }
    // an app (or anyone) checks a payment by its reference: the answer comes from what K3 confirmed
    if (route === "verify" && req.method === "GET") {
      const ref = String(url.searchParams.get("ref") ?? "").slice(0, 60);
      const { data: t } = await db.from("k3_payments").select("id,status,amount,product,receipt,done_at").eq("id", ref).maybeSingle();
      if (!t || !String(t.product).startsWith("app:")) return json(req, 404, { error: "No such app payment." });
      const { data: link } = await db.from("k3_chain").select("seq,hash").eq("kind", "payment").in("ref", [t.receipt, t.id].filter(Boolean)).limit(1);
      return json(req, 200, { paid: t.status === "paid", status: t.status, amount: Number(t.amount), product: String(t.product).slice(4), receipt: t.receipt, at: t.done_at, link: link?.[0] ? { n: link[0].seq, hash: link[0].hash } : null });
    }
    return json(req, 404, { error: "not found" });
  } catch (e) {
    console.error(e);
    return json(req, 500, { error: "Server error. Try again." });
  }
});
