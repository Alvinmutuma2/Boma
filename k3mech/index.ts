// k3mech: "/mechanize" and "/swe" in K3. The work people pretend to do, done.
// POST /run {mode: "mechanize"|"swe", task, input, note?}   GET /me (what you may use today)
// mechanize: any signed-in K3 member.  swe: builders holding an LC seat, K3 Global members, and the K3nyan.
// Secret: ANTHROPIC_API_KEY (same as the K3nyan). Optional: MECH_MODEL, SWE_MODEL, MECH_PER_DAY (20), SWE_PER_DAY (10), MECH_DAILY_CAP (400)
import { createClient } from "npm:@supabase/supabase-js@2";

const env = (k: string, d = "") => Deno.env.get(k) ?? d;
const AKEY = () => env("ANTHROPIC_API_KEY");
const MODEL = { mechanize: env("MECH_MODEL", "claude-opus-5-5"), swe: env("SWE_MODEL", "claude-opus-5-5") };
const PER_DAY = { mechanize: Number(env("MECH_PER_DAY", "20")), swe: Number(env("SWE_PER_DAY", "10")) };
const CAP = Number(env("MECH_DAILY_CAP", "400"));
const OWNER = "254759610468";
const ALLOW = [...env("ALLOW_ORIGIN", "").split(","), "https://k3nya.com"].map((s) => s.trim()).filter(Boolean);
const db = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"));

const TASKS: Record<string, string> = {
  reply: "Write the reply to this email or message, ready to send.",
  shorten: "Rewrite this as a short version that keeps every fact, ask and date.",
  notes: "Turn these rough notes into a clear message ready to send.",
  followup: "Write a polite follow-up to this, asking for what is still outstanding.",
  newcust: "Write a first message to a new customer, from what is below: who they are and what is offered. Short, warm, one clear ask. No pressure, no promises that are not in the input.",
  quote: "Write a clear quote or pitch from these details: what is done, for how much, by when. Only prices and dates given below; anything missing becomes [fill in].",
  winback: "Write a short, friendly message to a customer who stopped coming back, inviting them back. No guilt, no discounts unless the input gives one.",
  checkin: "Write a short check-in to a regular customer: thank them, ask how things are, and offer the next booking if the input mentions one.",
  other: "Do what the person asks with this text.",
};
const SYS_MECH = `You are K3's mechanizer on k3nya.com. People spend hours on work they half-pretend to do: long emails, replies, follow-ups. You do it for them.
Write the finished thing, ready to copy and send. No preamble, no "Here is", no sign-off notes about yourself.
Match the language of the input (English, Kiswahili or Sheng) unless the person asks otherwise. Plain, warm, short sentences.
Never invent facts, names, prices, dates or promises that are not in the input. Where something is missing, write [fill in: what].
Never include passwords, PINs or M-Pesa PINs.`;
const SYS_SWE = `You are K3's software engineer, working for the builders of native k3nya.com.
K3's stack: static HTML/JS pages on GitHub Pages (k3nya.com), Supabase Postgres with row level security, Supabase Edge Functions in Deno/TypeScript, K3 Pay over Paystack (M-Pesa and cards), K3 sessions from k3pay /login, a proof chain table k3_chain.
K3's rules you build in: the server sets every price; money counts only when K3 confirms it, never a screenshot or SMS; records of money are append-only; every screen has a back button, survives a refresh and offers "Other" wherever there are choices; plain words for people who don't read much.
Answer in this order: 1) what you'll build, in three lines; 2) the complete files, each in its own code block with its path; 3) how to test it, one step per line. Keep it to what was asked.`;

const cors = (req: Request): Record<string, string> => {
  const o = req.headers.get("origin") ?? "";
  return ALLOW.includes(o) || ALLOW.includes("*") ? { "Access-Control-Allow-Origin": o, "Access-Control-Allow-Headers": "content-type, authorization", "Access-Control-Allow-Methods": "GET,POST,OPTIONS" } : {};
};
const json = (req: Request, code: number, obj: unknown) => new Response(JSON.stringify(obj), { status: code, headers: { "Content-Type": "application/json", ...cors(req) } });
async function who(req: Request) {
  const t = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!t) return null;
  const { data } = await db.from("k3_sessions").select("phone").eq("token", t).maybeSingle();
  return data?.phone ?? null;
}
async function mayUseSwe(phone: string) {
  if (phone === OWNER) return true;
  const [{ data: seat }, { data: u }] = await Promise.all([
    db.from("k3_builders").select("spot").eq("phone", phone).eq("status", "claimed").maybeSingle(),
    db.from("k3_users").select("tier").eq("phone", phone).maybeSingle()]);
  return !!seat || u?.tier === "global";
}
async function used(id: string, day: string) {
  const { data } = await db.from("k3nyan_usage").select("n").eq("who", id).eq("day", day).maybeSingle();
  return data?.n ?? 0;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
  const route = new URL(req.url).pathname.replace(/\/+$/, "").split("/").pop();
  try {
    const me = await who(req);
    if (!me) return json(req, 401, { error: "Sign in to K3 first." });
    const day = new Date().toISOString().slice(0, 10);
    if (route === "me" && req.method === "GET") {
      const swe = await mayUseSwe(me);
      return json(req, 200, { swe, left: { mechanize: Math.max(0, PER_DAY.mechanize - await used("mech:" + me, day)), swe: swe ? Math.max(0, PER_DAY.swe - await used("swe:" + me, day)) : 0 } });
    }
    if (route === "run" && req.method === "POST") {
      if (!AKEY()) return json(req, 503, { error: "Mechanize is switching on. Try again soon." });
      const b = await req.json().catch(() => ({}));
      const mode = b.mode === "swe" ? "swe" : "mechanize";
      const input = String(b.input ?? "").trim().slice(0, 8000), note = String(b.note ?? "").trim().slice(0, 600);
      if (input.length < 3) return json(req, 400, { error: mode === "swe" ? "Describe what to build." : "Paste the email, message or notes." });
      if (mode === "swe" && !await mayUseSwe(me)) return json(req, 403, { error: "/swe is for builders with an LC key and K3 Global members." });
      const id = (mode === "swe" ? "swe:" : "mech:") + me;
      if (await used(id, day) >= PER_DAY[mode]) return json(req, 429, { error: "That's today's limit. Back tomorrow." });
      const { data: all } = await db.from("k3nyan_usage").select("who,n").eq("day", day).or("who.like.mech:%,who.like.swe:%");
      if ((all ?? []).reduce((s, r) => s + (r.n ?? 0), 0) >= CAP) return json(req, 503, { error: "Very busy today. Try again tomorrow." });
      const task = TASKS[String(b.task ?? "")] ?? TASKS.other;
      const content = mode === "swe" ? `Build this for k3nya.com:\n${input}${note ? "\n\nExtra: " + note : ""}` : `${task}${note ? "\nHow: " + note : ""}\n\n---\n${input}`;
      const r = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "x-api-key": AKEY(), "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({ model: MODEL[mode], max_tokens: mode === "swe" ? 6000 : 1500, system: mode === "swe" ? SYS_SWE : SYS_MECH, messages: [{ role: "user", content }] }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) {
        console.error("anthropic", r.status, JSON.stringify(j));
        return json(req, 502, { error: r.status === 429 ? "Lots of work right now. Try again in a minute." : "Couldn't do it just now. Try again." });
      }
      const out = (j.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("").trim();
      await db.rpc("k3nyan_bump", { p_who: id, p_in: j.usage?.input_tokens ?? 0, p_out: j.usage?.output_tokens ?? 0 });
      return json(req, 200, { out: out || "Try again?", left: Math.max(0, PER_DAY[mode] - await used(id, day)) });
    }
    return json(req, 404, { error: "not found" });
  } catch (e) {
    console.error(e);
    return json(req, 500, { error: "Server error. Try again." });
  }
});
