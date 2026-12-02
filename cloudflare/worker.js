const H = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS", "Access-Control-Allow-Headers": "Content-Type,Authorization" };
const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { ...H, "Content-Type": "application/json; charset=utf-8" } });
const err = (m, s = 400) => json({ error: m }, s);
const FIELDS = ["cat","brand","name","vol","price","shape","color","key","goals","descr","perks","photo","stock","order_days","hidden","sort"];
const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS products (id TEXT PRIMARY KEY, cat TEXT, brand TEXT, name TEXT, vol TEXT, price INTEGER, shape TEXT, color TEXT, key TEXT, goals TEXT, descr TEXT, perks TEXT, photo TEXT, stock TEXT, order_days TEXT, hidden INTEGER DEFAULT 0, sort INTEGER DEFAULT 0, updated_at TEXT)",
  "CREATE TABLE IF NOT EXISTS photos (name TEXT PRIMARY KEY, type TEXT, data BLOB)",
  "CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)",
  "CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, exp INTEGER)"
];
let ready = false;
async function init(db) { if (ready) return; await db.batch(SCHEMA.map(s => db.prepare(s))); ready = true; }
const getMeta = async (db, k) => (await db.prepare("SELECT v FROM meta WHERE k=?").bind(k).first())?.v ?? null;
const setMeta = (db, k, v) => db.prepare("INSERT INTO meta (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(k, v).run();

const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
const rnd = n => hex(crypto.getRandomValues(new Uint8Array(n)));
async function hashPass(pass, salt) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pass), "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: new TextEncoder().encode(salt), iterations: 100000 }, key, 256));
}
async function authed(req, db) {
  const t = (req.headers.get("Authorization") || "").replace(/^Bearer /, "");
  if (!t) return false;
  const s = await db.prepare("SELECT exp FROM sessions WHERE token=?").bind(t).first();
  return !!s && s.exp > Date.now();
}

const rowOut = r => ({ ...r, goals: JSON.parse(r.goals || "[]"), perks: JSON.parse(r.perks || "[]"), hidden: !!r.hidden });
function rowIn(p) {
  const v = {};
  for (const f of FIELDS) if (f in p) v[f] = f === "goals" || f === "perks" ? JSON.stringify(Array.isArray(p[f]) ? p[f] : []) : f === "hidden" ? (p[f] ? 1 : 0) : f === "price" || f === "sort" ? Math.round(Number(p[f]) || 0) : String(p[f] ?? "").slice(0, 4000);
  return v;
}
async function upsert(db, id, p) {
  const v = rowIn(p), keys = Object.keys(v);
  const cols = ["id", ...keys, "updated_at"], vals = [id, ...keys.map(k => v[k]), new Date().toISOString()];
  const upd = [...keys, "updated_at"].map(k => `${k}=excluded.${k}`).join(",");
  return db.prepare(`INSERT INTO products (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")}) ON CONFLICT(id) DO UPDATE SET ${upd}`).bind(...vals);
}
function b64ToBytes(s) { const bin = atob(s.replace(/^data:[^,]+,/, "")); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; }

export default {
  async fetch(req, env) {
    if (req.method === "OPTIONS") return new Response(null, { headers: H });
    const db = env.DB, url = new URL(req.url), path = url.pathname.replace(/\/+$/, "") || "/", m = req.method;
    try {
      await init(db);
      if (path === "/" ) return json({ ok: true, service: "pro-yxod-api" });

      if (path === "/products" && m === "GET") {
        const all = url.searchParams.get("all") === "1" && await authed(req, db);
        const { results } = await db.prepare(`SELECT * FROM products ${all ? "" : "WHERE hidden=0"} ORDER BY sort`).all();
        return json(results.map(rowOut));
      }

      const ph = path.match(/^\/photo\/([\w.-]+)$/);
      if (ph && m === "GET") {
        const r = await db.prepare("SELECT type, data FROM photos WHERE name=?").bind(ph[1]).first();
        if (!r) return new Response("not found", { status: 404, headers: H });
        return new Response(new Uint8Array(r.data), { headers: { ...H, "Content-Type": r.type || "image/jpeg", "Cache-Control": "public, max-age=31536000, immutable" } });
      }

      if (path === "/login" && m === "POST") {
        const { password } = await req.json();
        if (!password || String(password).length < 4) return err("Введите пароль", 400);
        let salt = await getMeta(db, "salt"), hash = await getMeta(db, "hash"), first = false;
        if (!hash) { salt = rnd(16); hash = await hashPass(password, salt); await setMeta(db, "salt", salt); await setMeta(db, "hash", hash); first = true; }
        else if (await hashPass(password, salt) !== hash) { await new Promise(r => setTimeout(r, 800)); return err("Неверный пароль", 401); }
        const token = rnd(24);
        await db.batch([db.prepare("DELETE FROM sessions WHERE exp < ?").bind(Date.now()), db.prepare("INSERT INTO sessions (token, exp) VALUES (?, ?)").bind(token, Date.now() + 30 * 864e5)]);
        return json({ token, first });
      }

      if (path === "/import" && m === "POST") {
        if (await getMeta(db, "imported")) return err("Уже перенесено", 403);
        const { rows = [], photos = {} } = await req.json();
        const st = [];
        for (const [name, data] of Object.entries(photos)) if (/^[\w.-]+$/.test(name)) st.push(db.prepare("INSERT OR REPLACE INTO photos (name,type,data) VALUES (?,?,?)").bind(name, "image/jpeg", b64ToBytes(data)));
        for (const r of rows) if (r && r.id) st.push(await upsert(db, String(r.id), r));
        if (st.length) await db.batch(st);
        await setMeta(db, "imported", new Date().toISOString());
        return json({ ok: true, rows: rows.length, photos: Object.keys(photos).length });
      }

      if (!(await authed(req, db))) return err("Войдите заново", 401);

      if (path === "/photo" && m === "POST") {
        const buf = await req.arrayBuffer();
        if (!buf.byteLength || buf.byteLength > 1900000) return err("Фото слишком большое", 413);
        const name = rnd(6) + "-" + Date.now().toString(36) + ".jpg";
        await db.prepare("INSERT INTO photos (name,type,data) VALUES (?,?,?)").bind(name, req.headers.get("Content-Type") || "image/jpeg", buf).run();
        return json({ url: url.origin + "/photo/" + name });
      }

      const pm = path.match(/^\/products\/([\w-]+)$/);
      if (pm) {
        const id = pm[1];
        if (m === "PUT" || m === "PATCH") {
          const body = await req.json();
          if (m === "PATCH" && !(await db.prepare("SELECT id FROM products WHERE id=?").bind(id).first())) return err("Товар не найден", 404);
          await (await upsert(db, id, body)).run();
          return json({ ok: true, id });
        }
        if (m === "DELETE") { await db.prepare("DELETE FROM products WHERE id=?").bind(id).run(); return json({ ok: true, id }); }
      }

      if (path === "/products" && m === "POST") {
        const { rows = [] } = await req.json();
        const st = []; for (const r of rows) if (r && r.id) st.push(await upsert(db, String(r.id), r));
        if (st.length) await db.batch(st);
        return json({ ok: true, rows: st.length });
      }

      if (path === "/logout" && m === "POST") {
        const t = (req.headers.get("Authorization") || "").replace(/^Bearer /, "");
        await db.prepare("DELETE FROM sessions WHERE token=?").bind(t).run();
        return json({ ok: true });
      }
      return err("Not found", 404);
    } catch (e) { return err(String(e && e.message || e), 500); }
  }
};
