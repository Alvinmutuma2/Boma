// k3deal: one deal, from handshake to payout. Kept apart from k3pay, so a problem here never touches payments.
// Routes: POST /new  GET /view?d=&w=  POST /pay  POST /done  POST /approve  POST /problem
// Money in: M-Pesa through Paystack (the k3pay webhook settles it; a database trigger marks the deal paid).
// Money out: for now the K3nyan pays the worker by hand from Volt and records the M-Pesa code.
// The buyer pays the price plus the fee for sending the worker's cut to M-Pesa.
import { createClient } from "npm:@supabase/supabase-js@2";

const env = (k: string, d = "") => Deno.env.get(k) ?? d;
const KEY = () => env("PAYSTACK_SECRET_KEY");
const OWNER = env("TOA_PHONE", "254759610468");
const MAX = 50000; // while this isn't final: KSh 50,000 per deal at most
const ALLOW = env("ALLOW_ORIGIN", "https://k3nya.com").split(",");
const db = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"));

const cors = (req: Request): Record<string, string> => {
  const o = req.headers.get("origin") ?? "";
  return ALLOW.includes(o) || ALLOW.includes("*") ? { "Access-Control-Allow-Origin": o, "Access-Control-Allow-Headers": "content-type, authorization", "Access-Control-Allow-Methods": "GET,POST,OPTIONS" } : {};
};
const json = (req: Request, code: number, obj: unknown) => new Response(JSON.stringify(obj), { status: code, headers: { "Content-Type": "application/json", ...cors(req) } });
const hex = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, "0")).join("");
const phone254 = (p: unknown) => { const s = String(p ?? "").replace(/\D/g, ""); if (/^0[17]\d{8}$/.test(s)) return "254" + s.slice(1); if (/^254[17]\d{8}$/.test(s)) return s; return null; };
const mask = (p: string) => /^254\d{9}$/.test(p) ? "0" + p.slice(3, 6) + "···" + p.slice(-3) : p;
const fee = (price: number, pct: number) => Math.round(price * pct / 100);
// Paystack's published fee to send to an M-Pesa wallet (Kenya). The buyer pays it, on top of the price.
const sendFee = (cut: number) => cut <= 1500 ? 20 : cut <= 20000 ? 40 : 60;
async function who(req: Request) {
  const t = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!t) return null;
  const { data } = await db.from("k3_sessions").select("phone").eq("token", t).maybeSingle();
  return data?.phone ?? null;
}
const note = (phone: string, body: string) => db.from("k3_messages").insert({ phone, from_k3: true, body });
const event = (deal: string, kind: string, n: string | null = null) => db.from("k3_deal_events").insert({ deal, kind, note: n });
const show = (d: Record<string, any>, role: string) => ({
  code: d.code, role, what: d.what, due: d.due, price: Number(d.price), fee: fee(Number(d.price), Number(d.fee_pct)),
  worker_gets: Number(d.price) - fee(Number(d.price), Number(d.fee_pct)), fee_pct: Number(d.fee_pct),
  send_fee: Number(d.send_fee), buyer_pays: Number(d.price) + Number(d.send_fee),
  status: d.status, worker_name: d.worker_name, worker: mask(d.worker_phone), buyer: mask(d.buyer),
  created_at: d.created_at, paid_at: d.paid_at, done_at: d.done_at, approved_at: d.approved_at, paid_out_at: d.paid_out_at,
});

Deno.serve(async (req) => {
  const url = new URL(req.url);
  const route = url.pathname.replace(/\/+$/, "").split("/").pop();
  try {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
    const b = req.method === "POST" ? await req.json().catch(() => ({})) : {};
    const get = async (code: unknown) => (await db.from("k3_deals").select("*").eq("code", String(code ?? "").toUpperCase()).maybeSingle()).data;

    // 1. The buyer writes the deal (must be a K3 member)
    if (route === "new" && req.method === "POST") {
      const me = await who(req); if (!me) return json(req, 401, { error: "Join K3 first (KSh 1, once), then make the deal." });
      const wp = phone254(b.worker_phone), name = String(b.worker_name ?? "").trim().slice(0, 60), what = String(b.what ?? "").trim().slice(0, 200), due = String(b.due ?? "").trim().slice(0, 60);
      const price = Math.round(Number(b.price));
      if (!wp) return json(req, 400, { error: "Add the worker's Safaricom number." });
      if (wp === me) return json(req, 400, { error: "The worker can't be you." });
      if (name.length < 2 || what.length < 3) return json(req, 400, { error: "Add the worker's name and what they'll do." });
      if (!(price >= 50 && price <= MAX)) return json(req, 400, { error: `The price must be between KSh 50 and KSh ${MAX.toLocaleString("en-KE")} for now.` });
      const code = "D-" + hex(3).toUpperCase(), wt = hex(8);
      const { error } = await db.from("k3_deals").insert({ code, buyer: me, worker_phone: wp, worker_name: name, worker_token: wt, what, due: due || null, price, send_fee: sendFee(price - fee(price, 2)) });
      if (error) return json(req, 500, { error: "Couldn't save the deal. Try again." });
      await event(code, "agreed", `${name} · ${what} · KSh ${price}`);
      return json(req, 200, { code, worker_link: `https://k3nya.com/deal/?d=${code}&w=${wt}` });
    }
    // 2. Anyone in the deal sees where it stands
    if (route === "view" && req.method === "GET") {
      const d = await get(url.searchParams.get("d")); if (!d) return json(req, 404, { error: "No such deal." });
      const me = await who(req), w = url.searchParams.get("w");
      const role = w && w === d.worker_token ? "worker" : me && me === d.buyer ? "buyer" : null;
      if (!role) return json(req, 403, { error: "This deal belongs to someone else." });
      const { data: ev } = await db.from("k3_deal_events").select("kind,note,at").eq("deal", d.code).order("id");
      return json(req, 200, { ...show(d, role), events: ev ?? [] });
    }
    // 3. The buyer pays: M-Pesa prompt for the price plus the sending fee
    if (route === "pay" && req.method === "POST") {
      const me = await who(req); const d = await get(b.d);
      if (!d || d.buyer !== me) return json(req, 403, { error: "Only the buyer can pay this deal." });
      if (d.status !== "agreed") return json(req, 409, { error: "This deal is already paid." });
      if (!KEY()) return json(req, 503, { error: "K3 Pay is not switched on yet." });
      const r = await fetch("https://api.paystack.co/charge", { method: "POST", headers: { Authorization: "Bearer " + KEY(), "Content-Type": "application/json" },
        body: JSON.stringify({ email: me + "@k3nya.com", amount: (Number(d.price) + Number(d.send_fee)) * 100, currency: "KES", mobile_money: { phone: "+" + me, provider: "mpesa" }, metadata: { product: "deal", deal: d.code } }) }).then((x) => x.json()).catch(() => ({}));
      const ref = r?.data?.reference;
      if (!r.status || !ref || r?.data?.status === "failed") return json(req, 502, { error: r?.data?.gateway_response || r.message || "M-Pesa did not accept the request." });
      await db.from("k3_payments").insert({ id: ref, phone: me, amount: Number(d.price) + Number(d.send_fee), product: "deal", deal: d.code });
      return json(req, 200, { id: ref, message: r?.data?.display_text || "Check your phone and enter your M-Pesa PIN." });
    }
    // 4. The worker says the work is done
    if (route === "done" && req.method === "POST") {
      const d = await get(b.d); if (!d || b.w !== d.worker_token) return json(req, 403, { error: "This link isn't for this deal." });
      if (d.status !== "paid") return json(req, 409, { error: d.status === "agreed" ? "Wait until the buyer has paid." : "Already marked done." });
      await db.from("k3_deals").update({ status: "done", done_at: new Date().toISOString() }).eq("id", d.id).eq("status", "paid");
      await event(d.code, "done", d.worker_name);
      await note(d.buyer, `✅ ${d.worker_name} says "${d.what}" is done. Check it, then approve: k3nya.com/deal/?d=${d.code}`);
      return json(req, 200, { ok: true });
    }
    // 5. The buyer approves: the worker's cut is now due
    if ((route === "approve" || route === "problem") && req.method === "POST") {
      const me = await who(req); const d = await get(b.d);
      if (!d || d.buyer !== me) return json(req, 403, { error: "Only the buyer can do this." });
      if (route === "problem") {
        if (!["paid", "done"].includes(d.status)) return json(req, 409, { error: "This deal can't be disputed now." });
        const why = String(b.why ?? "").trim().slice(0, 300); if (why.length < 3) return json(req, 400, { error: "Say what's wrong." });
        await db.from("k3_deals").update({ status: "disputed" }).eq("id", d.id);
        await event(d.code, "disputed", why);
        await note(OWNER, `⚠️ Deal ${d.code} disputed by ${mask(me)}: ${why}`);
        return json(req, 200, { ok: true });
      }
      if (d.status !== "done") return json(req, 409, { error: "Approve after the worker marks it done." });
      await db.from("k3_deals").update({ status: "approved", approved_at: new Date().toISOString() }).eq("id", d.id).eq("status", "done");
      const f = fee(Number(d.price), Number(d.fee_pct)), out = Number(d.price) - f;
      await event(d.code, "approved", `Pay ${d.worker_name} KSh ${out} · K3 ${d.fee_pct}% = KSh ${f}`);
      await note(OWNER, `💸 Deal ${d.code} approved. Pay ${d.worker_name} (${mask(d.worker_phone)}) KSh ${out.toLocaleString("en-KE")} from Volt.`);
      return json(req, 200, { ok: true, worker_gets: out, fee: f });
    }
    return json(req, 404, { error: "not found" });
  } catch (e) {
    console.error(e);
    return json(req, 500, { error: "Server error. Try again." });
  }
});
