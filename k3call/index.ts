// K3 Call: introduces up to six phones to each other. Voice and video then go straight between them, locked with keys only those phones have. K3 never carries, hears or sees a call. Supabase Edge Function "k3call".
import { createClient } from "npm:@supabase/supabase-js@2";
const env = (k: string, d = "") => Deno.env.get(k) ?? d, ALLOW = env("ALLOW_ORIGIN", "https://k3nya.com").split(",");
const db = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"));
type Row = Record<string, any>;
const cors = (q: Request): Record<string, string> => { const o = q.headers.get("origin") ?? ""; return ALLOW.includes(o) || ALLOW.includes("*") ? { "Access-Control-Allow-Origin": o, "Access-Control-Allow-Headers": "content-type, authorization", "Access-Control-Allow-Methods": "GET,POST,OPTIONS" } : {}; };
const json = (q: Request, s: number, o: unknown) => new Response(JSON.stringify(o), { status: s, headers: { "Content-Type": "application/json", ...cors(q) } });
const must = async (r: PromiseLike<{ data: any; error: any }>) => { const { data, error } = await r; if (error) throw error; return data; };
const ABC = "abcdefghjkmnpqrstuvwxyz23456789", rnd = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => ABC[b % ABC.length]).join(""), now = () => new Date().toISOString(), ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const p254 = (p: unknown) => { const s = String(p ?? "").replace(/\D/g, ""); return /^0[17]\d{8}$/.test(s) ? "254" + s.slice(1) : /^254[17]\d{8}$/.test(s) ? s : null; };
const txt = (x: unknown, n: number) => String(x ?? "").replace(/\s+/g, " ").trim().slice(0, n), local = (p: string) => "0" + p.slice(3);
const count = async (k: string, mins: number) => (await db.from("k3_tries").select("k", { count: "exact", head: true }).eq("k", k).gte("at", ago(mins * 6e4))).count ?? 0;
// who the ring says is calling: the name K3 knows for that member, else the name they typed in K3 Call, and always their number beside it, so nobody can ring you pretending to be someone else
async function caller(me: string, typed: unknown) {
  const e = await must(db.from("k3_earners").select("name").eq("phone", me).maybeSingle()), n = txt(e?.name || typed, 30).replace(/[()<>\[\]]/g, "").replace(/\bis calling\b/gi, "").trim();
  return n ? `${n} (${local(me)})` : local(me);
}
// a phone rings at most three times an hour from the same person. The caller is never told whether a number is on K3.
async function ring(me: string, to: string, id: string, video: boolean, who: string) {
  if (await count(`ring:${me}:${to}`, 60) >= 3) return "You rang them three times this hour. Send the link instead."; await db.from("k3_tries").insert({ k: `ring:${me}:${to}` });
  const u = await must(db.from("k3_users").select("phone").eq("phone", to).maybeSingle()); if (u) await db.from("k3_messages").insert({ phone: to, from_k3: true, body: `${video ? "🎥" : "📞"} ${who} is calling you on K3. Answer: k3nya.com/call/?c=${id}` }); return null;
}
// the helpers that let two phones find each other. With a relay key set, calls also get through networks that block a straight line. The relay only sees locked data.
async function ice() {
  const base = [{ urls: ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"] }], id = env("CF_TURN_KEY_ID"), tk = env("CF_TURN_API_TOKEN"); if (!id || !tk) return base;
  try { const r = await fetch(`${env("CF_TURN_BASE", "https://rtc.live.cloudflare.com")}/v1/turn/keys/${id}/credentials/generate-ice-servers`, { method: "POST", signal: AbortSignal.timeout(4000), headers: { Authorization: "Bearer " + tk, "Content-Type": "application/json" }, body: JSON.stringify({ ttl: 21600 }) }), j = await r.json(), L = Array.isArray(j.iceServers) ? j.iceServers : j.iceServers ? [j.iceServers] : []; return r.ok && L.length ? L : base; } catch (e) { console.error("turn", String(e)); return base; }
}
Deno.serve(async (req) => {
  const url = new URL(req.url), route = url.pathname.replace(/\/+$/, "").split("/").pop() ?? "", post = req.method === "POST";
  try {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
    if (route === "health") return json(req, 200, { ok: true, relay: !!env("CF_TURN_KEY_ID") && !!env("CF_TURN_API_TOKEN") });
    const b: Row = post ? await req.json().catch(() => ({})) : {}, tk = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    const me: string | null = tk ? (await must(db.from("k3_sessions").select("phone").eq("token", tk).maybeSingle()))?.phone ?? null : null;
    if (route === "waiting") { // is somebody ringing me right now?
      if (!me) return json(req, 401, { error: "Sign in with your K3 key first." });
      const C = await must(db.from("k3_calls").select("id,host,video,no_phones,k3_call_people(phone,gone,seen_at,name,pid)").contains("to_phones", [me]).eq("ended", false).gte("at", ago(18e5)).order("at", { ascending: false }).limit(3));
      const c = C.find((c: Row) => !c.no_phones.includes(me) && !c.k3_call_people.some((p: Row) => p.phone === me) && c.k3_call_people.some((p: Row) => !p.gone && p.seen_at > ago(2e4)));
      return json(req, 200, c ? { id: c.id, from: local(c.host), name: c.k3_call_people.find((p: Row) => p.phone === c.host)?.name ?? null, video: c.video } : {});
    }
    if (route === "new" && post) {
      if (!me) return json(req, 401, { error: "Sign in with your K3 key first." }); if (await count("call:" + me, 60) >= 30) return json(req, 429, { error: "That's a lot of calls this hour. Wait a little." });
      const raw = (Array.isArray(b.to) ? b.to : b.to ? [b.to] : []).slice(0, 5), to = [...new Set(raw.map(p254))]; if (to.includes(null)) return json(req, 400, { error: "The number should look like 0712345678." }); if (to.includes(me)) return json(req, 400, { error: "That is your own number." });
      const id = rnd(18), video = !!b.video; await must(db.from("k3_calls").insert({ id, host: me, to_phones: to, video })); await db.from("k3_tries").insert({ k: "call:" + me });
      const who = await caller(me, b.name); let e: string | null = null; for (const p of to as string[]) e = await ring(me, p, id, video, who) ?? e; if (e && to.length === 1) { await db.from("k3_calls").update({ ended: true }).eq("id", id); return json(req, 429, { error: e }); } return json(req, 200, { id });
    }
    const id = String((post ? b.id : url.searchParams.get("id")) ?? "").slice(0, 20), over = { error: "That call is over. Ask them to call again." }, c: Row | null = id ? await must(db.from("k3_calls").select("*").eq("id", id).maybeSingle()) : null; if (!c || Date.now() - Date.parse(c.at) > 6 * 36e5) return json(req, 404, over);
    if (route === "look") { const P = await must(db.from("k3_call_people").select("name").eq("call", id).eq("gone", false).gte("seen_at", ago(4e4)).order("pid")); return json(req, 200, { ended: c.ended, video: c.video, locked: c.locked, host: !!me && me === c.host, from: me && c.to_phones.includes(me) ? local(c.host) : null, names: P.map((p: Row) => p.name), full: P.length >= 6 }); }
    if (route === "no" && post) { if (me && c.to_phones.includes(me)) await must(db.from("k3_calls").update({ no_phones: [...new Set([...c.no_phones, me])] }).eq("id", id)); return json(req, 200, { ok: true }); }
    if (route === "enter" && post) {
      const key = rnd(18), pid = await must(db.rpc("k3_call_enter", { p_call: id, p_name: txt(b.name, 30) || "Guest", p_phone: me, p_key: key })); if (pid < 0) return json(req, 409, pid === -1 ? over : { error: pid === -2 ? "The caller has locked this call." : "This call is full. Six people is the most." });
      const P = await must(db.from("k3_call_people").select("pid,name").eq("call", id).eq("gone", false).neq("pid", pid).order("pid")); return json(req, 200, { pid, k: key, people: P, video: c.video, ice: await ice() });
    }
    // from here on, only someone inside the call
    const pid = Math.floor(Number(post ? b.pid : url.searchParams.get("pid"))) || 0, k = String((post ? b.k : url.searchParams.get("k")) ?? ""), p = await must(db.from("k3_call_people").select("pid,gone,name").eq("call", id).eq("pid", pid).eq("key", k).maybeSingle()); if (!p) return json(req, 403, { error: "You are not in this call." });
    if (route === "poll") {
      if (c.ended) return json(req, 200, { ended: true }); await must(db.from("k3_call_people").update({ seen_at: now(), gone: false }).eq("call", id).eq("pid", pid));
      const [P, S] = await Promise.all([must(db.from("k3_call_people").select("pid,name").eq("call", id).eq("gone", false).gte("seen_at", ago(4e4)).neq("pid", pid).order("pid")), must(db.from("k3_call_sig").select("id,f,kind,body").eq("call", id).eq("t", pid).order("id").limit(20))]);
      if (S.length) await must(db.from("k3_call_sig").delete().in("id", S.map((s: Row) => s.id))); // read once, then wiped
      return json(req, 200, { people: P, sig: S.map((s: Row) => ({ f: s.f, kind: s.kind, body: s.body })), no: c.no_phones.length, asked: c.to_phones.length, locked: c.locked });
    }
    if (route === "sig" && post) { const t = Math.floor(Number(b.to)) || 0, x = String(b.body ?? ""); if (!["offer", "answer"].includes(b.kind) || !x.startsWith("v=0") || x.length > 30000 || t === pid) return json(req, 400, { error: "no" }); if ((await must(db.from("k3_call_sig").select("id").eq("call", id).eq("f", pid).limit(41))).length > 40) return json(req, 429, { error: "Too fast." }); await must(db.from("k3_call_sig").insert({ call: id, f: pid, t, kind: b.kind, body: x })); return json(req, 200, { ok: true }); }
    if (route === "add" && post) { if (!me) return json(req, 401, { error: "Send them the link instead." }); const to = p254(b.to); if (!to) return json(req, 400, { error: "The number should look like 0712345678." }); if (to === me) return json(req, 400, { error: "That is your own number." }); if (c.locked) return json(req, 409, { error: "This call is locked. Unlock it first." }); const e = await ring(me, to, id, c.video, await caller(me, p.name)); if (e) return json(req, 429, { error: e }); await must(db.from("k3_calls").update({ to_phones: [...new Set([...c.to_phones, to])].slice(-20), no_phones: c.no_phones.filter((x: string) => x !== to) }).eq("id", id)); return json(req, 200, { ok: true }); }
    if (route === "lock" && post) { if (me !== c.host) return json(req, 403, { error: "Only the person who started the call can lock it." }); await must(db.from("k3_calls").update({ locked: !!b.on }).eq("id", id)); return json(req, 200, { ok: true }); }
    if (route === "leave" && post) { await must(db.from("k3_call_people").update({ gone: true }).eq("call", id).eq("pid", pid)); await must(db.from("k3_call_sig").delete().eq("call", id).or(`f.eq.${pid},t.eq.${pid}`)); const L = await must(db.from("k3_call_people").select("pid").eq("call", id).eq("gone", false).gte("seen_at", ago(4e4))); if (!L.length) await must(db.from("k3_calls").update({ ended: true }).eq("id", id)); return json(req, 200, { ok: true }); }
    return json(req, 404, { error: "not found" });
  } catch (e) { console.error(e); return json(req, 500, { error: "Server error. Try again." }); }
});
