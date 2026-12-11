// Web + panel de turnos + recordatorios de Mauro Merayo.
// Un solo Worker de Cloudflare (plan gratis):
//   - sirve la web pública y el panel desde la carpeta web/ (archivos estáticos)
//   - /api/*        API del panel (con contraseña)
//   - tarea programada cada hora: recordatorios
//   - /whatsapp     respuestas de los pacientes (solo modo automático)
//   - /conectar     conexión opcional con Google Calendar
//
// MODO "asistido" (gratis): a las DIGEST_HOUR le llega a Mauro un mail con los turnos de mañana,
//   y en el panel tiene la lista con un botón de WhatsApp por paciente.
// MODO "automatico" (Meta cobra cada mensaje): el recordatorio sale solo unas REMINDER_HOURS antes.

import { EmailMessage } from "cloudflare:email";
import {
  argLocal, argDate, argHour, addMinutes, rowToTurno, reminderText, waLink, validateTurno, overlaps,
  digestHtml, mime, templatePayload, esc, fmtDay, OFFSET,
} from "./lib.js";

const COOKIE = "mm_sesion";

// ---------- base de datos: se crea sola la primera vez ----------
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS turnos (id TEXT PRIMARY KEY, nombre TEXT NOT NULL, telefono TEXT NOT NULL, telefono_raw TEXT NOT NULL,
    inicio TEXT NOT NULL, duracion INTEGER NOT NULL DEFAULT 45, tipo TEXT NOT NULL DEFAULT 'Primera consulta', modalidad TEXT NOT NULL DEFAULT 'presencial',
    notas TEXT NOT NULL DEFAULT '', estado TEXT NOT NULL DEFAULT 'pendiente', recordatorio_at TEXT, gcal_id TEXT, meet_link TEXT,
    creado_at TEXT NOT NULL, actualizado_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_turnos_inicio ON turnos (inicio)`,
  `CREATE INDEX IF NOT EXISTS idx_turnos_telefono ON turnos (telefono)`,
  `CREATE TABLE IF NOT EXISTS ajustes (k TEXT PRIMARY KEY, v TEXT NOT NULL, exp INTEGER)`,
];
let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch(SCHEMA.map((q) => env.DB.prepare(q)));
  schemaReady = true;
}

// Guardado chico de claves (sesión, intentos de login, Google) en la misma base
const kv = (env) => ({
  async get(k) {
    const r = await env.DB.prepare("SELECT v, exp FROM ajustes WHERE k = ?").bind(k).first();
    return r && (!r.exp || r.exp > Date.now()) ? r.v : null;
  },
  async put(k, v, opt = {}) {
    const exp = opt.expirationTtl ? Date.now() + opt.expirationTtl * 1000 : null;
    await env.DB.prepare("INSERT INTO ajustes (k, v, exp) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, exp = excluded.exp").bind(k, v, exp).run();
  },
  async delete(k) { await env.DB.prepare("DELETE FROM ajustes WHERE k = ?").bind(k).run(); },
});
const SESSION_DAYS = 30;

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(ensureSchema(env).then(() => runReminders(env, new Date())).catch((e) => console.error("Tarea:", e.stack || e)));
  },

  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    try {
      if (url.pathname.startsWith("/api/") || url.pathname === "/whatsapp" || url.pathname.startsWith("/oauth") || url.pathname === "/conectar") await ensureSchema(env);
      if (url.pathname.startsWith("/api/")) return await api(req, env, ctx, url);
      if (url.pathname === "/whatsapp") return await whatsappWebhook(req, env, url);
      if (url.pathname === "/conectar") return (await isAuthed(req, env)) ? connectGoogle(env, url) : Response.redirect(`${url.origin}/admin/`, 302);
      if (url.pathname === "/oauth/callback") return await oauthCallback(env, url);
      if (url.pathname === "/admin") return Response.redirect(`${url.origin}/admin/`, 301);
      return env.ASSETS.fetch(req);
    } catch (e) {
      console.error(e.stack || e);
      return json({ error: "Error interno. Probá de nuevo en un momento." }, 500);
    }
  },
};

// ================= API del panel =================

async function api(req, env, ctx, url) {
  const path = url.pathname.slice(4); // saca "/api"
  const m = req.method;

  if (path === "/login" && m === "POST") return login(req, env);
  if (path === "/logout" && m === "POST") return json({ ok: true }, 200, { "Set-Cookie": `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0` });
  if (!(await isAuthed(req, env))) return json({ error: "Sesión vencida. Volvé a entrar." }, 401);
  if (m !== "GET" && !(req.headers.get("content-type") || "").includes("application/json") && !path.endsWith("/recordado") && !path.endsWith("/enviar")) {
    return json({ error: "Formato inválido." }, 415);
  }

  if (path === "/estado" && m === "GET") {
    return json({
      modo: (env.MODE || "asistido").toLowerCase(), google: !!(await kv(env).get("google_refresh_token")),
      googleSync: env.GCAL_SYNC === "true", hoy: argDate(new Date()), duracion: Number(env.DURACION || 45),
      whatsapp: !!(env.WA_TOKEN && env.WA_PHONE_ID),
    });
  }

  if (path === "/turnos" && m === "GET") {
    const desde = url.searchParams.get("desde"), hasta = url.searchParams.get("hasta");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(desde || "") || !/^\d{4}-\d{2}-\d{2}$/.test(hasta || "")) return json({ error: "Rango inválido." }, 400);
    const { results } = await env.DB.prepare("SELECT * FROM turnos WHERE inicio >= ? AND inicio < ? ORDER BY inicio")
      .bind(desde, hasta + "T99").all();
    return json({ turnos: results.map((r) => withLinks(r, env)) });
  }

  if (path === "/pacientes" && m === "GET") {
    const q = `%${(url.searchParams.get("q") || "").trim()}%`;
    const { results } = await env.DB.prepare(
      "SELECT nombre, telefono_raw, MAX(inicio) AS ultimo FROM turnos WHERE nombre LIKE ? GROUP BY telefono ORDER BY ultimo DESC LIMIT 8",
    ).bind(q).all();
    return json({ pacientes: results });
  }

  if (path === "/turnos" && m === "POST") {
    const body = await req.json().catch(() => ({}));
    const { data, errors } = validateTurno(body);
    if (errors.length) return json({ error: errors.join(" ") }, 400);
    const conflict = await findConflict(env, data);
    if (conflict && !body.forzar) return json({ error: `Se superpone con ${conflict.nombre} a las ${conflict.inicio.slice(11)} h.`, conflicto: true }, 409);
    const now = new Date().toISOString();
    const row = { id: crypto.randomUUID(), ...data, estado: "pendiente", recordatorio_at: null, gcal_id: null, meet_link: null, creado_at: now, actualizado_at: now };
    await env.DB.prepare(
      `INSERT INTO turnos (id,nombre,telefono,telefono_raw,inicio,duracion,tipo,modalidad,notas,estado,creado_at,actualizado_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).bind(row.id, row.nombre, row.telefono, row.telefono_raw, row.inicio, row.duracion, row.tipo, row.modalidad, row.notas, row.estado, now, now).run();
    ctx.waitUntil(gcalSync(env, row).catch((e) => console.error("Google:", e)));
    return json({ turno: withLinks(row, env) }, 201);
  }

  const one = path.match(/^\/turnos\/([\w-]+)(?:(\/recordado)|(\/enviar))?$/);
  if (one) {
    const id = one[1];
    const cur = await env.DB.prepare("SELECT * FROM turnos WHERE id = ?").bind(id).first();
    if (!cur) return json({ error: "Ese turno ya no existe." }, 404);

    if (one[3] && m === "POST") {
      const out = await sendWhatsApp(env, cur);
      return out.ok ? json({ ok: true }) : json({ error: out.error }, 502);
    }
    if (one[2] && m === "POST") {
      await env.DB.prepare("UPDATE turnos SET recordatorio_at = ?, actualizado_at = ? WHERE id = ?").bind(new Date().toISOString(), new Date().toISOString(), id).run();
      return json({ ok: true });
    }
    if (m === "PUT") {
      const body = await req.json().catch(() => ({}));
      const { data, errors } = validateTurno(body, true);
      if (errors.length) return json({ error: errors.join(" ") }, 400);
      const next = { ...cur, ...data };
      if ((data.inicio && data.inicio !== cur.inicio) || (data.duracion && data.duracion !== cur.duracion)) {
        const conflict = await findConflict(env, next, id);
        if (conflict && !body.forzar) return json({ error: `Se superpone con ${conflict.nombre} a las ${conflict.inicio.slice(11)} h.`, conflicto: true }, 409);
      }
      if (data.inicio && data.inicio !== cur.inicio) { next.recordatorio_at = null; if (!data.estado) next.estado = "pendiente"; }
      next.actualizado_at = new Date().toISOString();
      await env.DB.prepare(
        `UPDATE turnos SET nombre=?,telefono=?,telefono_raw=?,inicio=?,duracion=?,tipo=?,modalidad=?,notas=?,estado=?,recordatorio_at=?,actualizado_at=? WHERE id=?`,
      ).bind(next.nombre, next.telefono, next.telefono_raw, next.inicio, next.duracion, next.tipo, next.modalidad, next.notas, next.estado, next.recordatorio_at, next.actualizado_at, id).run();
      ctx.waitUntil(gcalSync(env, next).catch((e) => console.error("Google:", e)));
      return json({ turno: withLinks(next, env) });
    }
    if (m === "DELETE") {
      await env.DB.prepare("DELETE FROM turnos WHERE id = ?").bind(id).run();
      ctx.waitUntil(gcalDelete(env, cur).catch((e) => console.error("Google:", e)));
      return json({ ok: true });
    }
  }
  return json({ error: "No encontrado." }, 404);
}

function withLinks(r, env) {
  const t = rowToTurno(r, env);
  return { ...r, wa: waLink(t, env), mensaje: reminderText(t, env) };
}

async function findConflict(env, t, exceptId = "") {
  const day = t.inicio.slice(0, 10);
  const { results } = await env.DB.prepare(
    "SELECT id,nombre,inicio,duracion FROM turnos WHERE inicio >= ? AND inicio < ? AND estado != 'cancelado' AND id != ?",
  ).bind(day, day + "T99", exceptId).all();
  return results.find((o) => overlaps(t, o)) || null;
}

// ================= sesión =================

// Clave que firma las sesiones: la de los secretos si existe; si no, una al azar guardada en KV.
async function sessionSecret(env) {
  if (env.SESSION_SECRET) return env.SESSION_SECRET;
  let k = await kv(env).get("session_secret");
  if (!k) { k = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join(""); await kv(env).put("session_secret", k); }
  return k;
}

async function login(req, env) {
  const ip = req.headers.get("cf-connecting-ip") || "x";
  const key = `fallos:${ip}`;
  const fails = Number((await kv(env).get(key)) || 0);
  if (fails >= 8) return json({ error: "Demasiados intentos. Esperá 15 minutos." }, 429);
  const { password } = await req.json().catch(() => ({}));
  const secret = await sessionSecret(env);
  if (!env.ADMIN_PASSWORD || !(await safeEqual(String(password || ""), env.ADMIN_PASSWORD, secret))) {
    await kv(env).put(key, String(fails + 1), { expirationTtl: 900 });
    return json({ error: "Contraseña incorrecta." }, 401);
  }
  const exp = Date.now() + SESSION_DAYS * 86400e3;
  const token = `${exp}.${await hmacHex(secret, String(exp))}`;
  return json({ ok: true }, 200, { "Set-Cookie": `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}` });
}

async function isAuthed(req, env) {
  const c = (req.headers.get("cookie") || "").split(/;\s*/).find((x) => x.startsWith(COOKIE + "="));
  if (!c) return false;
  const [exp, sig] = c.slice(COOKIE.length + 1).split(".");
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  const secret = await sessionSecret(env);
  return safeEqual(sig, await hmacHex(secret, exp), secret);
}

async function hmacHex(secret, msg) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg)));
  return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Comparación en tiempo constante (compara los HMAC de ambos textos)
async function safeEqual(a, b, secret = "k") {
  const [x, y] = await Promise.all([hmacHex(secret, a), hmacHex(secret, b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers } });
}

// ================= recordatorios =================

async function runReminders(env, now) {
  const mode = (env.MODE || "asistido").toLowerCase();
  if (mode === "automatico") return runAutomatic(env, now);
  if (argHour(now) !== Number(env.DIGEST_HOUR || 18)) return;
  const date = argDate(now, 1);
  const { results } = await env.DB.prepare("SELECT * FROM turnos WHERE inicio >= ? AND inicio < ? AND estado NOT IN ('cancelado') ORDER BY inicio")
    .bind(date, date + "T99").all();
  if (!results.length) return;
  const turnos = results.map((r) => rowToTurno(r, env));
  const panel = env.SITE_URL ? `${env.SITE_URL.replace(/\/$/, "")}/admin/` : "";
  await sendMail(env, `Turnos de mañana (${fmtDay(date + "T12:00")}): ${turnos.length}`, digestHtml(date, turnos, env, panel));
}

async function runAutomatic(env, now) {
  const lead = Number(env.REMINDER_HOURS || 24);
  const { results } = await env.DB.prepare(
    "SELECT * FROM turnos WHERE inicio >= ? AND inicio < ? AND estado = 'pendiente' AND recordatorio_at IS NULL ORDER BY inicio",
  ).bind(argLocal(now, 1), argLocal(now, lead + 1)).all();
  for (const r of results) {
    const out = await sendWhatsApp(env, r);
    if (!out.ok) console.error("WhatsApp rechazó el envío", r.telefono, out.error);
  }
}

// Manda la plantilla de recordatorio a un turno y lo marca como enviado
async function sendWhatsApp(env, r) {
  if (!env.WA_TOKEN || !env.WA_PHONE_ID) return { ok: false, error: "Falta conectar WhatsApp (WA_TOKEN y WA_PHONE_ID)." };
  const send = (to) => fetch(`https://graph.facebook.com/v21.0/${env.WA_PHONE_ID}/messages`, {
    method: "POST", headers: { Authorization: `Bearer ${env.WA_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(templatePayload({ ...rowToTurno(r, env), phone: to }, env)),
  });
  let res = await send(r.telefono);
  // Argentina: según la cuenta, WhatsApp espera el número con o sin el 9 después del 54. Si falla, prueba el otro formato.
  if (!res.ok && r.telefono.startsWith("549")) {
    const alt = await send("54" + r.telefono.slice(3));
    if (alt.ok) res = alt;
  }
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    return { ok: false, error: j.error?.error_data?.details || j.error?.message || `WhatsApp respondió ${res.status}` };
  }
  await env.DB.prepare("UPDATE turnos SET recordatorio_at = ? WHERE id = ?").bind(new Date().toISOString(), r.id).run();
  return { ok: true };
}

async function whatsappWebhook(req, env, url) {
  if (req.method === "GET") {
    const ok = !!env.WA_VERIFY_TOKEN && url.searchParams.get("hub.verify_token") === env.WA_VERIFY_TOKEN;
    return new Response(ok ? url.searchParams.get("hub.challenge") : "forbidden", { status: ok ? 200 : 403 });
  }
  const raw = await req.text();
  const sig = req.headers.get("x-hub-signature-256") || "";
  if (!env.WA_APP_SECRET || !sig.startsWith("sha256=") || !(await safeEqual(sig.slice(7), await hmacHex(env.WA_APP_SECRET, raw), env.WA_APP_SECRET))) {
    return new Response("bad signature", { status: 401 });
  }
  const body = JSON.parse(raw);
  for (const entry of body.entry || []) for (const ch of entry.changes || []) for (const msg of ch.value?.messages || []) {
    const payload = msg.button?.payload || msg.interactive?.button_reply?.id || "";
    const [kind, id] = payload.split("|");
    if (!id || !["OK", "REPRO"].includes(kind)) continue;
    const estado = kind === "OK" ? "confirmado" : "reprogramar";
    const r = await env.DB.prepare("SELECT * FROM turnos WHERE id = ?").bind(id).first();
    if (!r) continue;
    await env.DB.prepare("UPDATE turnos SET estado = ?, actualizado_at = ? WHERE id = ?").bind(estado, new Date().toISOString(), id).run();
    if (estado === "reprogramar") {
      await sendMail(env, `${r.nombre} quiere reprogramar su turno`,
        `<p><b>${esc(r.nombre)}</b> (+${esc(r.telefono)}) tocó “Necesito reprogramar” para el turno del ${esc(fmtDay(r.inicio))} a las ${esc(r.inicio.slice(11))} h. Escribile para darle otro horario.</p>`).catch(console.error);
    }
  }
  return new Response("ok");
}

async function sendMail(env, subject, html) {
  if (!env.EMAIL || !env.FROM_EMAIL || env.FROM_EMAIL.includes("TUDOMINIO")) { console.log("Mail desactivado (falta dominio):", subject); return; }
  const from = env.FROM_EMAIL, to = env.MAURO_EMAIL;
  await env.EMAIL.send(new EmailMessage(from, to, mime({ from: `Turnos <${from}>`, to, subject, html, domain: from.split("@")[1] })));
}

// ================= Google Calendar (opcional) =================
// Si GCAL_SYNC = "true" y Mauro conectó su cuenta, cada turno del panel se copia a su Google Calendar.

const SCOPE = "https://www.googleapis.com/auth/calendar.events";

async function connectGoogle(env, url) {
  const state = crypto.randomUUID();
  await kv(env).put(`state:${state}`, "1", { expirationTtl: 600 });
  const q = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID, redirect_uri: `${url.origin}/oauth/callback`, response_type: "code",
    scope: SCOPE, access_type: "offline", prompt: "consent", state,
  });
  return Response.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${q}`, 302);
}

async function oauthCallback(env, url) {
  const state = url.searchParams.get("state");
  if (!state || !(await kv(env).get(`state:${state}`))) return html("<p>El enlace venció. Volvé a tocar “Conectar Google Calendar” en el panel.</p>", 400);
  await kv(env).delete(`state:${state}`);
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code: url.searchParams.get("code") || "", client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: `${url.origin}/oauth/callback`, grant_type: "authorization_code" }),
  });
  const j = await r.json();
  if (!j.refresh_token) return html(`<p>Google no devolvió el permiso: ${esc(j.error_description || j.error || "sin detalle")}</p>`, 400);
  await kv(env).put("google_refresh_token", j.refresh_token);
  return html(`<p>✅ Google Calendar quedó conectado. <a href="/admin/">Volver al panel</a></p>`);
}

function html(body, status = 200) {
  return new Response(`<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font:16px system-ui;max-width:520px;margin:48px auto;padding:0 16px;color:#0e2a3a">${body}</body>`, { status, headers: { "Content-Type": "text/html; charset=utf-8" } });
}

async function googleToken(env) {
  if (env.GCAL_SYNC !== "true") return null;
  const refresh = await kv(env).get("google_refresh_token");
  if (!refresh) return null;
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, refresh_token: refresh, grant_type: "refresh_token" }),
  });
  return (await r.json()).access_token || null;
}

async function gcalSync(env, t) {
  const token = await googleToken(env);
  if (!token) return;
  const cal = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(env.CALENDAR_ID || "primary")}/events`;
  if (t.estado === "cancelado") return gcalDelete(env, t, token);
  const ev = {
    summary: `${t.estado === "confirmado" ? "✅ " : ""}${t.nombre} · ${t.tipo}`,
    description: `WhatsApp: ${t.telefono_raw}${t.notas ? `\n\n${t.notas}` : ""}\n\nCargado desde el panel.`,
    start: { dateTime: `${t.inicio}:00${OFFSET}`, timeZone: "America/Argentina/Buenos_Aires" },
    end: { dateTime: `${addMinutes(t.inicio, t.duracion)}:00${OFFSET}`, timeZone: "America/Argentina/Buenos_Aires" },
    location: t.modalidad === "online" ? "" : (env.DIRECCION || ""),
  };
  if (t.modalidad === "online" && !t.gcal_id) ev.conferenceData = { createRequest: { requestId: t.id, conferenceSolutionKey: { type: "hangoutsMeet" } } };
  const r = await fetch(t.gcal_id ? `${cal}/${encodeURIComponent(t.gcal_id)}?conferenceDataVersion=1` : `${cal}?conferenceDataVersion=1`, {
    method: t.gcal_id ? "PATCH" : "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(ev),
  });
  if (!r.ok) throw new Error(`Google ${r.status}: ${await r.text()}`);
  const j = await r.json();
  await env.DB.prepare("UPDATE turnos SET gcal_id = ?, meet_link = COALESCE(?, meet_link) WHERE id = ?").bind(j.id, j.hangoutLink || null, t.id).run();
}

async function gcalDelete(env, t, token) {
  if (!t.gcal_id) return;
  token = token || (await googleToken(env));
  if (!token) return;
  await fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(env.CALENDAR_ID || "primary")}/events/${encodeURIComponent(t.gcal_id)}`, { method: "DELETE", headers: { Authorization: `Bearer ${token}` } });
  await env.DB.prepare("UPDATE turnos SET gcal_id = NULL WHERE id = ?").bind(t.id).run().catch(() => {});
}
