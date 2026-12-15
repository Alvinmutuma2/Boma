// k3builders: the "/" side of K3 chat. People who build native k3nya.com, on 100 builder seats with LC keys.
// Routes (signed-in K3 members): GET /me  POST /apply  POST /claim {key}  POST /take {job}  POST /submit {job, link}
//         public: GET /jobs
import { createClient } from "npm:@supabase/supabase-js@2";

const env = (k: string, d = "") => Deno.env.get(k) ?? d;
const ALLOW = [...env("ALLOW_ORIGIN", "").split(","), "https://k3nya.com"].map((s) => s.trim()).filter(Boolean);
const db = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"));
const OWNER = "254759610468";
const ROLES = ["volunteer", "part_time", "full_time", "other"];
const WAYS = ["hunt", "farm", "both", "other"];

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
const note = (phone: string, body: string) => db.from("k3_messages").insert({ phone, from_k3: true, body });
const jobView = (j: Record<string, any>, me: string | null) => ({ id: j.id, title: j.title, what: j.what, area: j.area, fits: j.fits, coins: j.coins, way: j.way ?? "farm", status: j.status, mine: !!me && j.taken_by === me, link: j.taken_by === me ? j.link : null });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
  const route = new URL(req.url).pathname.replace(/\/+$/, "").split("/").pop();
  try {
    const me = await who(req);
    if (route === "jobs" && req.method === "GET") {
      const { data } = await db.from("k3_jobs").select("*").order("status").order("coins", { ascending: false });
      return json(req, 200, (data ?? []).map((j) => jobView(j, me)));
    }
    if (!me) return json(req, 401, { error: "Sign in to K3 first." });
    if (route === "me" && req.method === "GET") {
      const [{ data: r }, { data: s }, { data: a }] = await Promise.all([
        db.from("k3_builder_requests").select("role,role_note,way,way_note,skills,at").eq("phone", me).maybeSingle(),
        db.from("k3_builders").select("spot,status,claimed_at").eq("phone", me).maybeSingle(),
        db.from("k3_coin_awards").select("coins").eq("phone", me)]);
      return json(req, 200, { owner: me === OWNER, request: r, seat: s ? { spot: s.spot, status: s.status } : null, coins: (a ?? []).reduce((x, y) => x + y.coins, 0) });
    }
    if (route === "apply" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      const role = String(b.role ?? ""), skills = String(b.skills ?? "").trim().slice(0, 300), rn = String(b.role_note ?? "").trim().slice(0, 80);
      const way = WAYS.includes(String(b.way)) ? String(b.way) : null, wn = String(b.way_note ?? "").trim().slice(0, 80);
      if (!ROLES.includes(role)) return json(req, 400, { error: "Pick how you'll build: volunteer, part time, full time or other." });
      if (skills.length < 3) return json(req, 400, { error: "Say what you can build or do." });
      if (b.ip_ok !== true) return json(req, 400, { error: "Accept the rule first: what's built inside k3nya.com is native K3." });
      await db.from("k3_builder_requests").upsert({ phone: me, role, role_note: role === "other" ? rn || null : null, way, way_note: way === "other" ? wn || null : null, skills, ip_ok: true, at: new Date().toISOString() });
      await note(OWNER, `🛠 New builder request: ${me} · ${role.replace("_", " ")}${rn ? " (" + rn + ")" : ""}${way ? " · " + ({ hunt: "🏹 hunter", farm: "🌱 farmer", both: "🏹🌱 both", other: "other: " + wn } as Record<string, string>)[way] : ""} · ${skills}`);
      return json(req, 200, { ok: true });
    }
    if (route === "claim" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      const key = String(b.key ?? "").trim().toUpperCase();
      if (!/^LC-\d{3}-[A-Z0-9]{6}$/.test(key)) return json(req, 400, { error: "An LC key looks like LC-001-ABC123." });
      const { data: seated } = await db.from("k3_builders").select("spot").eq("phone", me).maybeSingle();
      if (seated) return json(req, 409, { error: `You already hold seat ${seated.spot}.` });
      const { data: got } = await db.from("k3_builders").update({ phone: me, status: "claimed", claimed_at: new Date().toISOString() }).eq("lc_key", key).eq("status", "issued").select("spot");
      if (!got?.length) return json(req, 404, { error: "That key isn't open. Check it with the K3nyan." });
      await note(OWNER, `🔑 Builder seat ${got[0].spot} claimed by ${me}.`);
      return json(req, 200, { spot: got[0].spot });
    }
    if ((route === "take" || route === "submit") && req.method === "POST") {
      const { data: seat } = await db.from("k3_builders").select("spot").eq("phone", me).eq("status", "claimed").maybeSingle();
      if (!seat) return json(req, 403, { error: "Jobs are for builders with an LC key." });
      const b = await req.json().catch(() => ({}));
      const id = String(b.job ?? "");
      if (route === "take") {
        const { count } = await db.from("k3_jobs").select("id", { count: "exact", head: true }).eq("taken_by", me).in("status", ["taken", "submitted"]);
        if ((count ?? 0) >= 2) return json(req, 409, { error: "Finish one of your two jobs first." });
        const { data: t } = await db.from("k3_jobs").update({ status: "taken", taken_by: me, taken_at: new Date().toISOString() }).eq("id", id).eq("status", "open").select("title");
        if (!t?.length) return json(req, 409, { error: "Someone already took this job." });
        await note(OWNER, `🛠 Seat ${seat.spot} took "${t[0].title}".`);
        return json(req, 200, { ok: true });
      }
      const link = String(b.link ?? "").trim().slice(0, 300);
      if (!/^https:\/\//.test(link)) return json(req, 400, { error: "Add a link to the work (https://…)." });
      const { data: s } = await db.from("k3_jobs").update({ status: "submitted", link, submitted_at: new Date().toISOString() }).eq("id", id).eq("taken_by", me).eq("status", "taken").select("title");
      if (!s?.length) return json(req, 409, { error: "You can only hand in a job you're working on." });
      await note(OWNER, `✅ Seat ${seat.spot} handed in "${s[0].title}": ${link} · approve it in Volt.`);
      return json(req, 200, { ok: true });
    }
    return json(req, 404, { error: "not found" });
  } catch (e) {
    console.error(e);
    return json(req, 500, { error: "Server error. Try again." });
  }
});
