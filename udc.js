// =====================================================
//  СНК · наборы УДК (модуль Cloudflare Worker + D1)
//  Лежит рядом с worker.js; подключается в worker.js (см. инструкцию).
//  Маршруты:
//    GET    /api/udc            — список одобренных наборов (?all=1 для админа, ?mine=1 для участника)
//    GET    /api/udc/:id        — набор целиком
//    POST   /api/udc            — создать (участник → «на проверке», админ с publish:true → сразу опубликован)
//    PUT    /api/udc/:id        — правка (владелец, пока набор на проверке, или админ)
//    POST   /api/udc/:id/status — смена статуса (только админ)
//    DELETE /api/udc/:id        — удалить (админ или владелец своего непроверенного набора)
// =====================================================

const MAX_BYTES = 400 * 1024;
const MAX_RECORDS = 4000;
const clean = (s, max) => (s == null ? "" : String(s)).trim().slice(0, max);

function cleanPack(b) {
  const name = clean(b.name, 120);
  if (name.length < 3) return { error: "Укажите название набора (от 3 знаков)" };
  const list = Array.isArray(b.records) ? b.records : [];
  if (!list.length) return { error: "В наборе нет записей" };
  if (list.length > MAX_RECORDS) return { error: "Слишком много записей (максимум " + MAX_RECORDS + ")" };
  const seen = new Set();
  const records = [];
  for (const r of list) {
    if (!r || typeof r !== "object") continue;
    const code = clean(r.code, 80).replace(/^(УДК|UDC)\s*/i, "");
    if (!code || seen.has(code)) continue;
    seen.add(code);
    let title = r.title;
    if (title && typeof title === "object") {
      const o = {};
      for (const k of Object.keys(title).slice(0, 8)) o[clean(k, 5)] = clean(title[k], 200);
      title = o;
    } else title = clean(title, 200);
    let kw = r.keywords;
    if (typeof kw === "string") kw = kw.split(/[|;,]/);
    kw = (Array.isArray(kw) ? kw : []).map((k) => clean(k, 40).toLowerCase()).filter(Boolean).slice(0, 25);
    records.push({ code, title, section: clean(r.section, 60), keywords: kw });
  }
  if (!records.length) return { error: "Ни одной записи с кодом УДК" };
  const data = JSON.stringify({ records });
  if (data.length > MAX_BYTES) return { error: "Набор слишком большой (максимум 400 КБ)" };
  return { name, version: clean(b.version, 20) || "1", lang: clean(b.lang, 10), count: records.length, data };
}

export async function handleUdc(request, env, h) {
  const url = new URL(request.url);
  const path = url.pathname;
  if (path !== "/api/udc" && !path.startsWith("/api/udc/")) return null;

  const m = request.method;
  const parts = path.split("/"); // ["", "api", "udc", "<id>", "<action>"]
  const id = parts[3] || "";
  const admin = await h.isAdmin(request);
  const user = admin ? null : await h.getUser(request);

  // ---------- список ----------
  if (m === "GET" && !id) {
    let where = "status = 'approved'";
    const args = [];
    if (admin && url.searchParams.get("all") === "1") where = "1 = 1";
    else if (user && url.searchParams.get("mine") === "1") { where = "owner_id = ?"; args.push(user.id); }
    const { results } = await env.DB.prepare(
      "SELECT id, name, version, lang, count, status, owner_id, updated_at FROM udc_packs WHERE " + where + " ORDER BY updated_at DESC LIMIT 200"
    ).bind(...args).all();
    return h.json({ packs: results });
  }

  // ---------- один набор ----------
  if (m === "GET" && id) {
    const row = await env.DB.prepare("SELECT * FROM udc_packs WHERE id = ?").bind(id).first();
    if (!row) return h.json({ error: "not found" }, 404);
    const mine = user && row.owner_id === user.id;
    if (row.status !== "approved" && !admin && !mine) return h.json({ error: "not found" }, 404);
    let data = {};
    try { data = JSON.parse(row.data); } catch {}
    return h.json({ pack: { id: row.id, name: row.name, version: row.version, lang: row.lang, count: row.count, status: row.status, updated_at: row.updated_at, records: data.records || [] } });
  }

  // ---------- создание ----------
  if (m === "POST" && !id) {
    if (!admin && !user) return h.json({ error: "Войдите в аккаунт участника или как админ" }, 401);
    const b = await h.readJson(request);
    const f = cleanPack(b);
    if (f.error) return h.json({ error: f.error }, 400);
    const status = admin && b.publish ? "approved" : "pending";
    const newId = crypto.randomUUID();
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO udc_packs (id, name, version, lang, owner_id, status, count, data, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)"
    ).bind(newId, f.name, f.version, f.lang, user ? user.id : null, status, f.count, f.data, now, now).run();
    return h.json({ ok: true, id: newId, status }, 201);
  }

  if (!id) return h.json({ error: "not found" }, 404);
  const row = await env.DB.prepare("SELECT * FROM udc_packs WHERE id = ?").bind(id).first();
  if (!row) return h.json({ error: "not found" }, 404);
  const mine = user && row.owner_id === user.id;

  // ---------- правка ----------
  if (m === "PUT") {
    if (!admin && !(mine && row.status === "pending")) return h.json({ error: "Нет прав на правку" }, 403);
    const f = cleanPack(await h.readJson(request));
    if (f.error) return h.json({ error: f.error }, 400);
    await env.DB.prepare("UPDATE udc_packs SET name=?, version=?, lang=?, count=?, data=?, updated_at=? WHERE id=?")
      .bind(f.name, f.version, f.lang, f.count, f.data, Date.now(), id).run();
    return h.json({ ok: true });
  }

  // ---------- модерация ----------
  if (m === "POST" && parts[4] === "status") {
    if (!admin) return h.json({ error: "Нужен пароль админа" }, 401);
    const st = (await h.readJson(request)).status === "approved" ? "approved" : "pending";
    await env.DB.prepare("UPDATE udc_packs SET status = ?, updated_at = ? WHERE id = ?").bind(st, Date.now(), id).run();
    return h.json({ ok: true, status: st });
  }

  // ---------- удаление ----------
  if (m === "DELETE") {
    if (!admin && !(mine && row.status === "pending")) return h.json({ error: "Нет прав на удаление" }, 403);
    await env.DB.prepare("DELETE FROM udc_packs WHERE id = ?").bind(id).run();
    return h.json({ ok: true });
  }

  return h.json({ error: "not found" }, 404);
}
