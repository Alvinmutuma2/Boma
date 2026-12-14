// volt-paystack: Volt's window into Paystack. Read-only. It never moves money and never shows the key.
// POST /volt-paystack/check {secret}  ->  is the key set, does it work, live or test, balance,
//                                         last payments, last payouts to the bank, transfers on or off.
import { createClient } from "npm:@supabase/supabase-js@2";

const env = (k: string, d = "") => Deno.env.get(k) ?? d;
const KEY = () => env("PAYSTACK_SECRET_KEY").trim();
const ALLOW = [...env("ALLOW_ORIGIN", "").split(","), "https://k3nya.com", "https://alvinmutuma2.github.io"].map((s) => s.trim()).filter(Boolean);
const db = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"));

const cors = (req: Request): Record<string, string> => {
  const o = req.headers.get("origin") ?? "";
  return ALLOW.includes(o) || ALLOW.includes("*") ? { "Access-Control-Allow-Origin": o, "Access-Control-Allow-Headers": "content-type", "Access-Control-Allow-Methods": "POST,OPTIONS" } : {};
};
const json = (req: Request, code: number, obj: unknown) => new Response(JSON.stringify(obj), { status: code, headers: { "Content-Type": "application/json", ...cors(req) } });

async function isAdmin(secret: unknown) {
  if (typeof secret !== "string" || !secret.trim()) return false;
  const { data } = await db.from("app_secrets").select("v").eq("k", "admin").maybeSingle();
  return !!data && String(data.v).trim().toLowerCase() === secret.trim().toLowerCase();
}
// one Paystack read; returns {ok, code, body}
async function ps(path: string) {
  try {
    const r = await fetch("https://api.paystack.co" + path, { headers: { Authorization: "Bearer " + KEY() }, signal: AbortSignal.timeout(8000) });
    const body = await r.json().catch(() => ({}));
    return { ok: r.ok && body?.status === true, code: r.status, body };
  } catch (_) {
    return { ok: false, code: 0, body: { message: "Paystack didn't answer in time." } };
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
  const route = new URL(req.url).pathname.replace(/\/+$/, "").split("/").pop();
  if (route !== "check" || req.method !== "POST") return json(req, 404, { error: "not found" });
  const b = await req.json().catch(() => ({}));
  if (!await isAdmin(b.secret)) return json(req, 403, { error: "unauthorized" });

  const k = KEY();
  const out: Record<string, unknown> = {
    key_set: !!k,
    mode: k.startsWith("sk_live_") ? "live" : k.startsWith("sk_test_") ? "test" : k ? "unknown" : "off",
    key_end: k ? k.slice(-4) : null, // last 4 characters only, so you can tell which key it is
    webhook_url: env("SUPABASE_URL") + "/functions/v1/k3pay/paystack-webhook",
    checked_at: new Date().toISOString(),
  };
  // the last confirmed payment our own records hold (proof the webhook / settle loop is running)
  const { data: last } = await db.from("k3_payments").select("amount,product,done_at,created_at").eq("status", "paid").not("id", "like", "wire_%").order("created_at", { ascending: false }).limit(1);
  out.last_confirmed = last?.[0] ? { amount: Number(last[0].amount), product: last[0].product, at: last[0].done_at || last[0].created_at } : null;
  if (!k) return json(req, 200, { ...out, works: false, problem: "No Paystack secret key is set in Supabase." });

  const [bal, tx, st, tr] = await Promise.all([ps("/balance"), ps("/transaction?perPage=5"), ps("/settlement?perPage=5"), ps("/transfer?perPage=5")]);
  out.works = bal.ok;
  if (!bal.ok) out.problem = bal.code === 401 ? "Paystack refused the key. It may be wrong, old, or from another account." : String(bal.body?.message || "Paystack didn't accept the key.");
  out.balance = bal.ok ? (bal.body.data ?? []).map((x: { currency: string; balance: number }) => ({ currency: x.currency, amount: Number(x.balance) / 100 })) : [];
  out.payments = tx.ok ? (tx.body.data ?? []).map((t: Record<string, any>) => ({
    amount: Number(t.amount) / 100, currency: t.currency, status: t.status, channel: t.channel, ref: t.reference,
    receipt: t.receipt_number || null, at: t.paid_at || t.created_at,
  })) : [];
  out.settlements = st.ok ? (st.body.data ?? []).map((s: Record<string, any>) => ({ amount: Number(s.total_amount) / 100, status: s.status, date: s.settlement_date })) : [];
  // transfers: can Volt read them? (Reading working does not prove sending is switched on; the dashboard says that.)
  out.transfers = tr.ok ? { readable: true, recent: (tr.body.data ?? []).map((t: Record<string, any>) => ({ amount: Number(t.amount) / 100, status: t.status, at: t.created_at })) }
    : { readable: false, says: String(tr.body?.message || "Not available") };
  return json(req, 200, out);
});
