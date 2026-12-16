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
  digestHtml, mime, templatePayload, esc, fmtDay, OFFSET, normalizeAR,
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
  `CREATE TABLE IF NOT EXISTS mensajes (id TEXT PRIMARY KEY, turno_id TEXT, telefono TEXT NOT NULL, nombre TEXT NOT NULL DEFAULT '',
    tipo TEXT NOT NULL, texto TEXT NOT NULL DEFAULT '', recibido_at TEXT NOT NULL, leido INTEGER NOT NULL DEFAULT 0, wa_id TEXT UNIQUE)`,
  `CREATE INDEX IF NOT EXISTS idx_mensajes_turno ON mensajes (turno_id)`,
  `CREATE INDEX IF NOT EXISTS idx_mensajes_leido ON mensajes (leido)`,
  `CREATE TABLE IF NOT EXISTS pacientes (telefono TEXT PRIMARY KEY, nombre TEXT NOT NULL DEFAULT '', telefono_raw TEXT NOT NULL DEFAULT '',
    deporte TEXT NOT NULL DEFAULT '', objetivo TEXT NOT NULL DEFAULT '', inicio TEXT NOT NULL DEFAULT '', notas TEXT NOT NULL DEFAULT '',
    creado_at TEXT NOT NULL, actualizado_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS pac_notas (id TEXT PRIMARY KEY, telefono TEXT NOT NULL, fecha TEXT NOT NULL, texto TEXT NOT NULL, creado_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_pac_notas_tel ON pac_notas (telefono, fecha)`,
  `CREATE TABLE IF NOT EXISTS mediciones (id TEXT PRIMARY KEY, telefono TEXT NOT NULL, fecha TEXT NOT NULL, peso REAL, grasa REAL, cintura REAL, creado_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_mediciones_tel ON mediciones (telefono, fecha)`,
  `CREATE TABLE IF NOT EXISTS clics (dia TEXT NOT NULL, origen TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (dia, origen))`,
  `CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, sub TEXT NOT NULL, creado_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS visitas (dia TEXT NOT NULL, origen TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (dia, origen))`,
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
      if (url.pathname.startsWith("/api/") || url.pathname === "/whatsapp" || url.pathname.startsWith("/oauth") || url.pathname === "/conectar" || url.pathname === "/whatsapp-suscribir") await ensureSchema(env);
      if (url.pathname.startsWith("/api/")) return await api(req, env, ctx, url);
      if (url.pathname === "/whatsapp") return await whatsappWebhook(req, env, url);
      if (url.pathname === "/whatsapp-suscribir") return (await isAuthed(req, env)) ? suscribirWaba(env) : Response.redirect(`${url.origin}/admin/`, 302);
      if (url.pathname === "/conectar") return (await isAuthed(req, env)) ? connectGoogle(env, url) : Response.redirect(`${url.origin}/admin/`, 302);
      if (url.pathname === "/oauth/callback") return await oauthCallback(env, url);
      if (url.pathname === "/admin") return Response.redirect(`${url.origin}/admin/`, 301);
      // Link corto para "Cómo llegar" (se usa en el recordatorio de WhatsApp)
      if (url.pathname === "/llegar") return Response.redirect("https://www.google.com/maps/dir/?api=1&destination=-43.2567578%2C-65.306419", 302);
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
  if (path === "/clic" && m === "POST") return registrarClic(req, env);
  if (path === "/visita" && m === "POST") return registrarVisita(req, env);
  if (path === "/logout" && m === "POST") return json({ ok: true }, 200, { "Set-Cookie": `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0` });
  if (!(await isAuthed(req, env))) return json({ error: "Sesión vencida. Volvé a entrar." }, 401);
  if (m !== "GET" && !(req.headers.get("content-type") || "").includes("application/json") && !path.endsWith("/recordado") && !path.endsWith("/enviar")) {
    return json({ error: "Formato inválido." }, 415);
  }

  if (path === "/copia" && m === "GET") return copiaSeguridad(env);

  // Notificaciones al celular (Web Push)
  if (path === "/push/clave" && m === "GET") return json({ clave: (await vapid(env)).pub });
  if (path === "/push/suscribir" && m === "POST") {
    const { subscription } = await req.json().catch(() => ({}));
    if (!subscription?.endpoint || !/^https:\/\//.test(subscription.endpoint)) return json({ error: "Suscripción inválida." }, 400);
    await env.DB.prepare("INSERT INTO push_subs (endpoint, sub, creado_at) VALUES (?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET sub = excluded.sub")
      .bind(subscription.endpoint, JSON.stringify(subscription), new Date().toISOString()).run();
    return json({ ok: true });
  }
  if (path === "/push/quitar" && m === "POST") {
    const { endpoint } = await req.json().catch(() => ({}));
    if (endpoint) await env.DB.prepare("DELETE FROM push_subs WHERE endpoint = ?").bind(endpoint).run();
    return json({ ok: true });
  }
  if (path === "/push/probar" && m === "POST") {
    await kv(env).put("push_prueba", "1", { expirationTtl: 300 });
    return json({ enviados: await enviarPush(env) });
  }
  if (path === "/push/ultimo" && m === "GET") {
    if (await kv(env).get("push_prueba")) { await kv(env).delete("push_prueba"); return json({ prueba: true }); }
    const r = await env.DB.prepare("SELECT nombre, telefono, tipo, texto FROM mensajes WHERE tipo != 'saliente' ORDER BY recibido_at DESC LIMIT 1").first();
    return json(r || {});
  }

  if (path === "/estado" && m === "GET") {
    return json({
      modo: (env.MODE || "asistido").toLowerCase(), google: !!(await kv(env).get("google_refresh_token")),
      googleSync: env.GCAL_SYNC === "true", hoy: argDate(new Date()), duracion: Number(env.DURACION || 45),
      whatsapp: !!(env.WA_TOKEN && env.WA_PHONE_ID),
      nuevos: (await env.DB.prepare("SELECT COUNT(*) AS n FROM mensajes WHERE leido = 0").first())?.n || 0,
      clics: await resumenClics(env),
      alertas: await alertasSistema(env),
    });
  }

  if (path === "/turnos" && m === "GET") {
    const desde = url.searchParams.get("desde"), hasta = url.searchParams.get("hasta");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(desde || "") || !/^\d{4}-\d{2}-\d{2}$/.test(hasta || "")) return json({ error: "Rango inválido." }, 400);
    const { results } = await env.DB.prepare(
      `SELECT t.*, (SELECT COUNT(*) FROM mensajes m WHERE m.turno_id = t.id AND m.leido = 0) AS msg_nuevos
       FROM turnos t WHERE t.inicio >= ? AND t.inicio < ? ORDER BY t.inicio`)
      .bind(desde, hasta + "T99").all();
    return json({ turnos: results.map((r) => withLinks(r, env)) });
  }

  if (path === "/estadisticas" && m === "GET") return json(await estadisticas(env));

  if (path === "/mensajes" && m === "GET") {
    const turno = url.searchParams.get("turno");
    const q = turno
      ? env.DB.prepare(`SELECT m.*, t.inicio, t.nombre AS turno_nombre FROM mensajes m LEFT JOIN turnos t ON t.id = m.turno_id WHERE m.turno_id = ? ORDER BY m.recibido_at DESC LIMIT 50`).bind(turno)
      : env.DB.prepare(`SELECT m.*, t.inicio, t.nombre AS turno_nombre FROM mensajes m LEFT JOIN turnos t ON t.id = m.turno_id ORDER BY m.leido ASC, m.recibido_at DESC LIMIT 60`);
    const { results } = await q.all();
    const nuevos = await env.DB.prepare("SELECT COUNT(*) AS n FROM mensajes WHERE leido = 0").first();
    return json({ mensajes: results, nuevos: nuevos?.n || 0 });
  }
  // ---------- chat con un paciente: ver la conversación y responder desde la línea del consultorio ----------
  const chat = path.match(/^\/chat\/(\d{10,15})$/);
  if (chat && m === "GET") return json(await verChat(env, chat[1]));
  if (chat && m === "POST") {
    const { texto } = await req.json().catch(() => ({}));
    const t = String(texto || "").trim().slice(0, 2000);
    if (!t) return json({ error: "Escribí la respuesta." }, 400);
    const c = await verChat(env, chat[1]);
    if (!c.ventana_hasta || c.ventana_hasta < new Date().toISOString())
      return json({ error: "Pasaron más de 24 horas desde su último mensaje. WhatsApp solo deja escribirle de nuevo cuando el paciente te escriba, o mandándole un recordatorio de turno." }, 409);
    const r = await enviarTexto(env, chat[1], t);
    if (!r.ok) return json({ error: r.error }, 502);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO mensajes (id, turno_id, telefono, nombre, tipo, texto, recibido_at, leido, wa_id) VALUES (?,?,?,?,?,?,?,1,?)")
        .bind(crypto.randomUUID(), c.turno_id, chat[1], c.nombre, "saliente", t, new Date().toISOString(), r.id || null),
      env.DB.prepare("UPDATE mensajes SET leido = 1 WHERE telefono = ? AND leido = 0").bind(chat[1]),
    ]);
    return json(await verChat(env, chat[1]));
  }

  if (path === "/mensajes/leidos" && m === "POST") {
    const { ids, turno } = await req.json().catch(() => ({}));
    if (turno) await env.DB.prepare("UPDATE mensajes SET leido = 1 WHERE turno_id = ?").bind(String(turno)).run();
    else if (Array.isArray(ids) && ids.length) await env.DB.batch(ids.slice(0, 100).map((i) => env.DB.prepare("UPDATE mensajes SET leido = 1 WHERE id = ?").bind(String(i))));
    else await env.DB.prepare("UPDATE mensajes SET leido = 1 WHERE leido = 0").run();
    return json({ ok: true });
  }

  // ---------- pacientes: lista, ficha, notas y mediciones ----------
  if (path === "/pacientes/lista" && m === "GET") return json({ pacientes: await listaPacientes(env) });
  if (path === "/pacientes" && m === "POST") {
    const b = await req.json().catch(() => ({}));
    const tel = normalizeAR(b.telefono), nombre = String(b.nombre || "").trim().slice(0, 80);
    if (!nombre || !tel) return json({ error: "Completá nombre y un WhatsApp válido (con código de área)." }, 400);
    await guardarPaciente(env, tel, { ...b, nombre, telefono_raw: String(b.telefono).trim() });
    return json({ telefono: tel });
  }
  const pac = path.match(/^\/paciente\/(\d{10,15})(\/notas|\/mediciones)?$/);
  if (pac) {
    const tel = pac[1];
    if (!pac[2] && m === "GET") return json(await fichaPaciente(env, tel));
    if (!pac[2] && m === "PUT") { await guardarPaciente(env, tel, await req.json().catch(() => ({}))); return json(await fichaPaciente(env, tel)); }
    if (pac[2] === "/notas" && m === "POST") {
      const b = await req.json().catch(() => ({})), texto = String(b.texto || "").trim().slice(0, 4000), fecha = /^\d{4}-\d{2}-\d{2}$/.test(b.fecha || "") ? b.fecha : argDate(new Date());
      if (!texto) return json({ error: "Escribí la nota." }, 400);
      await env.DB.prepare("INSERT INTO pac_notas (id, telefono, fecha, texto, creado_at) VALUES (?,?,?,?,?)").bind(crypto.randomUUID(), tel, fecha, texto, new Date().toISOString()).run();
      return json(await fichaPaciente(env, tel));
    }
    if (pac[2] === "/mediciones" && m === "POST") {
      const b = await req.json().catch(() => ({})), fecha = /^\d{4}-\d{2}-\d{2}$/.test(b.fecha || "") ? b.fecha : argDate(new Date());
      const num = (v, lo, hi) => { const n = Number(String(v ?? "").replace(",", ".")); return v === "" || v == null || !isFinite(n) ? null : n >= lo && n <= hi ? Math.round(n * 10) / 10 : NaN; };
      const peso = num(b.peso, 20, 300), grasa = num(b.grasa, 2, 70), cintura = num(b.cintura, 30, 250);
      if ([peso, grasa, cintura].some(Number.isNaN)) return json({ error: "Revisá los valores: peso 20–300 kg, grasa 2–70 %, cintura 30–250 cm." }, 400);
      if (peso == null && grasa == null && cintura == null) return json({ error: "Cargá al menos un valor." }, 400);
      await env.DB.prepare("INSERT INTO mediciones (id, telefono, fecha, peso, grasa, cintura, creado_at) VALUES (?,?,?,?,?,?,?)").bind(crypto.randomUUID(), tel, fecha, peso, grasa, cintura, new Date().toISOString()).run();
      return json(await fichaPaciente(env, tel));
    }
  }
  const borra = path.match(/^\/(nota|medicion)\/([\w-]+)$/);
  if (borra && m === "DELETE") {
    await env.DB.prepare(`DELETE FROM ${borra[1] === "nota" ? "pac_notas" : "mediciones"} WHERE id = ?`).bind(borra[2]).run();
    return json({ ok: true });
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
    // Si es un paciente nuevo, queda agendado en la lista de pacientes
    const nuevo = await env.DB.prepare(`INSERT OR IGNORE INTO pacientes (telefono, nombre, telefono_raw, inicio, creado_at, actualizado_at) VALUES (?,?,?,?,?,?)`)
      .bind(row.telefono, row.nombre, row.telefono_raw, row.inicio.slice(0, 10), now, now).run();
    ctx.waitUntil(gcalSync(env, row).catch((e) => console.error("Google:", e)));
    return json({ turno: withLinks(row, env), pacienteNuevo: !!nuevo.meta?.changes }, 201);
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
      if (data.inicio && data.inicio !== cur.inicio) {
        // Nueva fecha: el recordatorio vuelve a salir, y si estaba "pide reprogramar" (o confirmado para la fecha vieja) queda pendiente
        next.recordatorio_at = null;
        if (!data.estado || ["reprogramar", "confirmado"].includes(data.estado)) next.estado = "pendiente";
      }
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

// ================= clics a WhatsApp desde la web =================
// Solo cuenta cuántas veces por día se toca un botón de WhatsApp y en qué sección. No guarda datos de la persona.
async function registrarClic(req, env) {
  const ua = req.headers.get("user-agent") || "";
  if (/bot|crawl|spider|preview|facebookexternalhit|whatsapp/i.test(ua)) return new Response(null, { status: 204 });
  const { origen } = await req.json().catch(() => ({}));
  const o = String(origen || "web").replace(/[^a-z0-9-]/gi, "").slice(0, 30) || "web";
  await env.DB.prepare("INSERT INTO clics (dia, origen, n) VALUES (?, ?, 1) ON CONFLICT(dia, origen) DO UPDATE SET n = n + 1").bind(argDate(new Date()), o).run();
  return new Response(null, { status: 204 });
}

// Cuenta visitas a la web por día y de dónde vienen (Google, Instagram, WhatsApp, directo). Sin datos personales.
async function registrarVisita(req, env) {
  const ua = req.headers.get("user-agent") || "";
  if (/bot|crawl|spider|preview|facebookexternalhit|whatsapp|lighthouse|headless/i.test(ua)) return new Response(null, { status: 204 });
  const { ref } = await req.json().catch(() => ({}));
  const r = String(ref || "").toLowerCase();
  const origen = !r ? "directo" : /google\./.test(r) ? "google" : /instagram/.test(r) ? "instagram" : /facebook|fb\./.test(r) ? "facebook" : /whatsapp|wa\.me/.test(r) ? "whatsapp" : "otros";
  await env.DB.prepare("INSERT INTO visitas (dia, origen, n) VALUES (?, ?, 1) ON CONFLICT(dia, origen) DO UPDATE SET n = n + 1").bind(argDate(new Date()), origen).run();
  return new Response(null, { status: 204 });
}

async function estadisticas(env) {
  const desde = argDate(new Date(), -29), hoy = argDate(new Date());
  const [vis, cli, visOrig, cliOrig, turnos, rec, msgs] = await Promise.all([
    env.DB.prepare("SELECT dia, SUM(n) AS n FROM visitas WHERE dia >= ? GROUP BY dia").bind(desde).all(),
    env.DB.prepare("SELECT dia, SUM(n) AS n FROM clics WHERE dia >= ? GROUP BY dia").bind(desde).all(),
    env.DB.prepare("SELECT origen, SUM(n) AS n FROM visitas WHERE dia >= ? GROUP BY origen ORDER BY n DESC").bind(desde).all(),
    env.DB.prepare("SELECT origen, SUM(n) AS n FROM clics WHERE dia >= ? GROUP BY origen ORDER BY n DESC").bind(desde).all(),
    env.DB.prepare("SELECT estado, COUNT(*) AS n FROM turnos WHERE inicio >= ? AND inicio < ? GROUP BY estado").bind(desde, hoy + "T99").all(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM turnos WHERE recordatorio_at IS NOT NULL AND inicio >= ?").bind(desde).first(),
    env.DB.prepare("SELECT tipo, COUNT(*) AS n FROM mensajes WHERE recibido_at >= ? AND tipo != 'saliente' GROUP BY tipo").bind(desde + "T00:00").all(),
  ]);
  const dias = Array.from({ length: 30 }, (_, i) => argDate(new Date(), i - 29));
  const map = (rows) => Object.fromEntries(rows.results.map((r) => [r.dia, r.n]));
  const v = map(vis), c = map(cli);
  return {
    dias: dias.map((d) => ({ dia: d, visitas: v[d] || 0, clics: c[d] || 0 })),
    visitasPorOrigen: visOrig.results, clicsPorSeccion: cliOrig.results,
    turnosPorEstado: Object.fromEntries(turnos.results.map((r) => [r.estado, r.n])),
    recordatorios: rec?.n || 0,
    mensajesPorTipo: Object.fromEntries(msgs.results.map((r) => [r.tipo, r.n])),
  };
}

async function resumenClics(env) {
  const hoy = argDate(new Date());
  const r = await env.DB.prepare(
    `SELECT COALESCE(SUM(CASE WHEN dia = ? THEN n END),0) AS hoy, COALESCE(SUM(CASE WHEN dia >= ? THEN n END),0) AS semana, COALESCE(SUM(CASE WHEN dia >= ? THEN n END),0) AS mes FROM clics WHERE dia >= ?`,
  ).bind(hoy, argDate(new Date(), -6), argDate(new Date(), -29), argDate(new Date(), -29)).first();
  return { hoy: r?.hoy || 0, semana: r?.semana || 0, mes: r?.mes || 0 };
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

// Chequeo diario: que el token y el número de WhatsApp sigan funcionando
async function chequearWhatsApp(env, now) {
  if (argHour(now) !== 9 || !env.WA_TOKEN || !env.WA_PHONE_ID) return;
  try {
    const r = await fetch(`https://graph.facebook.com/v21.0/${env.WA_PHONE_ID}?fields=display_phone_number,quality_rating,status,name_status`, { headers: { Authorization: `Bearer ${env.WA_TOKEN}` } });
    const j = await r.json().catch(() => ({}));
    const salud = r.ok ? { ok: true, at: now.toISOString(), numero: j.display_phone_number, calidad: j.quality_rating, estado: j.status } : { ok: false, at: now.toISOString(), error: j.error?.message || `Meta respondió ${r.status}` };
    await kv(env).put("wa_salud", JSON.stringify(salud));
  } catch (e) { await kv(env).put("wa_salud", JSON.stringify({ ok: false, at: now.toISOString(), error: "No se pudo contactar a Meta" })); }
}

async function runReminders(env, now) {
  await chequearWhatsApp(env, now);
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
  let sinBotones = false;
  const send = (to) => {
    const payload = templatePayload({ ...rowToTurno(r, env), phone: to }, env);
    if (sinBotones && payload.template.components) payload.template.components = payload.template.components.filter((c) => c.type !== "button");
    return fetch(`https://graph.facebook.com/v21.0/${env.WA_PHONE_ID}/messages`, {
      method: "POST", headers: { Authorization: `Bearer ${env.WA_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  };
  let res = await send(r.telefono);
  // Si la plantilla no tiene botones de respuesta, Meta rechaza los parámetros de botón: reintenta sin ellos
  if (!res.ok) {
    const j = await res.clone().json().catch(() => ({}));
    const msg = JSON.stringify(j.error || {});
    if (/13200\d|button|parameter/i.test(msg)) { sinBotones = true; const r2 = await send(r.telefono); if (r2.ok || r2.status !== 400) res = r2; else sinBotones = false; }
  }
  // Argentina: según la cuenta, WhatsApp espera el número con o sin el 9 después del 54. Si falla, prueba el otro formato.
  if (!res.ok && r.telefono.startsWith("549")) {
    const alt = await send("54" + r.telefono.slice(3));
    if (alt.ok) res = alt;
  }
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    const error = j.error?.error_data?.details || j.error?.message || `WhatsApp respondió ${res.status}`;
    await kv(env).put("wa_error", JSON.stringify({ at: new Date().toISOString(), error, paciente: r.nombre })).catch(() => {});
    return { ok: false, error };
  }
  await env.DB.prepare("UPDATE turnos SET recordatorio_at = ? WHERE id = ?").bind(new Date().toISOString(), r.id).run();
  await kv(env).put("wa_error", "").catch(() => {});
  await kv(env).put("wa_ok", new Date().toISOString()).catch(() => {});
  return { ok: true };
}

async function whatsappWebhook(req, env, url) {
  if (req.method === "GET") {
    const want = String(env.WA_VERIFY_TOKEN || "").trim(), got = String(url.searchParams.get("hub.verify_token") || "").trim();
    const ok = !!want && got === want;
    if (!ok) console.log("Webhook: el token de verificación no coincide", { recibido_largo: got.length, esperado_largo: want.length });
    return new Response(ok ? url.searchParams.get("hub.challenge") : "forbidden", { status: ok ? 200 : 403 });
  }
  const raw = await req.text();
  const sig = req.headers.get("x-hub-signature-256") || "";
  const appSecret = String(env.WA_APP_SECRET || "").trim();
  if (!appSecret || !sig.startsWith("sha256=") || !(await safeEqual(sig.slice(7), await hmacHex(appSecret, raw), appSecret))) {
    console.log("Webhook: firma inválida (revisar WA_APP_SECRET)");
    return new Response("bad signature", { status: 401 });
  }
  const body = JSON.parse(raw);
  for (const entry of body.entry || []) for (const ch of entry.changes || []) {
    const contactos = ch.value?.contacts || [];
    for (const msg of ch.value?.messages || []) {
      try { await handleIncoming(env, msg, contactos); } catch (e) { console.error("Webhook:", e.stack || e); }
    }
  }
  return new Response("ok");
}

// Número que manda WhatsApp ("54280…" o "549280…") -> el formato guardado en los turnos ("549…")
function waToLocal(from) {
  const d = String(from || "").replace(/\D/g, "");
  return d.startsWith("54") && !d.startsWith("549") ? "549" + d.slice(2) : d;
}

const TIPOS_MSG = { image: "[foto]", audio: "[audio]", video: "[video]", document: "[archivo]", sticker: "[sticker]", location: "[ubicación]", contacts: "[contacto]" };

async function handleIncoming(env, msg, contactos) {
  const tel = waToLocal(msg.from);
  const nombreWa = contactos.find((c) => c.wa_id === msg.from)?.profile?.name || "";
  const payload = msg.button?.payload || msg.interactive?.button_reply?.id || "";
  let [kind, turnoId] = payload.split("|");
  let tipo, texto;

  if (turnoId && (kind === "OK" || kind === "REPRO")) {
    tipo = kind === "OK" ? "confirmo" : "reprogramar";
    texto = msg.button?.text || msg.interactive?.button_reply?.title || (kind === "OK" ? "Confirmo" : "Necesito reprogramar");
  } else {
    tipo = "texto";
    texto = msg.text?.body || TIPOS_MSG[msg.type] || `[${msg.type || "mensaje"}]`;
    // ¿De qué turno habla? El próximo de ese número (o el último, si ya pasó)
    const hoy = argLocal(new Date(), -24);
    const t = (await env.DB.prepare("SELECT id FROM turnos WHERE telefono = ? AND inicio >= ? AND estado != 'cancelado' ORDER BY inicio LIMIT 1").bind(tel, hoy).first())
      || (await env.DB.prepare("SELECT id FROM turnos WHERE telefono = ? ORDER BY inicio DESC LIMIT 1").bind(tel).first());
    turnoId = t?.id || null;
  }

  const r = turnoId ? await env.DB.prepare("SELECT * FROM turnos WHERE id = ?").bind(turnoId).first() : null;
  const ins = await env.DB.prepare(
    "INSERT OR IGNORE INTO mensajes (id, turno_id, telefono, nombre, tipo, texto, recibido_at, leido, wa_id) VALUES (?,?,?,?,?,?,?,0,?)",
  ).bind(crypto.randomUUID(), r?.id || null, tel, r?.nombre || nombreWa, tipo, String(texto).slice(0, 2000), new Date().toISOString(), msg.id || null).run();
  if (!ins.meta?.changes) return; // WhatsApp a veces reenvía el mismo aviso: ya lo teníamos

  if (r && tipo !== "texto") {
    await env.DB.prepare("UPDATE turnos SET estado = ?, actualizado_at = ? WHERE id = ?")
      .bind(tipo === "confirmo" ? "confirmado" : "reprogramar", new Date().toISOString(), r.id).run();
  }
  await enviarPush(env).catch((e) => console.error("Push:", e.stack || e));
  if (tipo !== "confirmo") await avisarMauro(env, r, r?.nombre || nombreWa || `+${tel}`, tipo === "reprogramar" ? "pide reprogramar" : `escribió: “${String(texto).slice(0, 300)}”`);
}

// WhatsApp a Mauro cuando un paciente pide reprogramar o escribe algo
async function avisarMauro(env, r, quien, que) {
  const turno = r ? `${fmtDay(r.inicio)} ${r.inicio.slice(11)} h` : "sin turno cargado";
  await sendMail(env, `${quien} ${que.split(":")[0]}`, `<p><b>${esc(quien)}</b> (${esc(turno)}) ${esc(que)}</p>`).catch(console.error);
  if (!env.AVISO_TEMPLATE || !env.MAURO_WHATSAPP || !env.WA_TOKEN || !env.WA_PHONE_ID) return;
  const to = String(env.MAURO_WHATSAPP).replace(/\D/g, "");
  const send = (num) => fetch(`https://graph.facebook.com/v21.0/${env.WA_PHONE_ID}/messages`, {
    method: "POST", headers: { Authorization: `Bearer ${env.WA_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      messaging_product: "whatsapp", to: num, type: "template",
      template: { name: env.AVISO_TEMPLATE, language: { code: env.WA_LANG || "es_AR" },
        components: [{ type: "body", parameters: [quien, turno, que].map((text) => ({ type: "text", text: String(text).slice(0, 900) })) }] },
    }),
  });
  let res = await send(to);
  if (!res.ok && to.startsWith("549")) res = await send("54" + to.slice(3));
  if (!res.ok) console.error("Aviso a Mauro falló:", await res.text());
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

// Suscribe la cuenta de WhatsApp Business (WABA) a la app, para que Meta mande las respuestas de los pacientes al webhook
async function suscribirWaba(env) {
  const page = (titulo, texto, ok) => new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>WhatsApp</title><body style="font:17px system-ui,sans-serif;background:#e9f4f6;color:#0e2a3a;display:grid;place-items:center;min-height:100vh;margin:0;padding:20px"><div style="background:#fff;border-radius:20px;padding:28px;max-width:460px"><h2 style="margin:0 0 10px">${ok ? "✅" : "⚠️"} ${titulo}</h2><p style="line-height:1.5">${texto}</p><a href="/admin/" style="color:#1f7f95;font-weight:600">Volver al panel</a></div>`, { headers: { "Content-Type": "text/html; charset=utf-8" } });
  const waba = env.WA_WABA_ID;
  if (!env.WA_TOKEN || !waba) return page("Falta configurar", "Faltan WA_TOKEN o WA_WABA_ID.", false);
  const g = (method) => fetch(`https://graph.facebook.com/v21.0/${waba}/subscribed_apps`, { method, headers: { Authorization: `Bearer ${env.WA_TOKEN}` } }).then(async (r) => ({ ok: r.ok, j: await r.json().catch(() => ({})) }));
  const post = await g("POST");
  if (!post.ok) return page("No se pudo suscribir", esc(post.j.error?.message || "Error desconocido de Meta."), false);
  const list = await g("GET");
  const apps = (list.j.data || []).map((a) => esc(a.whatsapp_business_api_data?.name || a.name || a.id || "app")).join(", ");
  return page("Listo", `La cuenta de WhatsApp quedó conectada a la app${apps ? ` (<b>${apps}</b>)` : ""}. Ahora las respuestas de los pacientes llegan al panel. Probá escribiendo "hola" a la línea del consultorio.`, true);
}

// Problemas que el panel tiene que mostrar arriba de todo
async function alertasSistema(env) {
  const out = [];
  const parse = async (k) => { try { const v = await kv(env).get(k); return v ? JSON.parse(v) : null; } catch { return null; } };
  const err = await parse("wa_error"), salud = await parse("wa_salud");
  if (err) out.push({ tipo: "error", texto: `El último recordatorio no se pudo enviar (${err.paciente || "paciente"}): ${err.error}. El sistema reintenta solo cada hora; si sigue, revisá el pago en Meta o avisale a Gian.`, at: err.at });
  if (salud && !salud.ok) out.push({ tipo: "error", texto: `WhatsApp no responde: ${salud.error}. Puede ser el token o el número; avisale a Gian.`, at: salud.at });
  if (salud && salud.ok && /RED|FLAGGED/i.test(`${salud.calidad} ${salud.estado}`)) out.push({ tipo: "aviso", texto: `Meta marcó la calidad del número como ${salud.calidad || salud.estado}. Si los pacientes bloquean o reportan los mensajes, WhatsApp puede limitar los envíos.`, at: salud.at });
  return out;
}

// Copia de seguridad: todos los turnos y mensajes en un archivo
async function copiaSeguridad(env) {
  const turnos = (await env.DB.prepare("SELECT * FROM turnos ORDER BY inicio").all()).results;
  const mensajes = (await env.DB.prepare("SELECT * FROM mensajes ORDER BY id").all()).results;
  const f = argDate(new Date());
  return new Response(JSON.stringify({ creado: new Date().toISOString(), turnos, mensajes }, null, 1), {
    headers: { "Content-Type": "application/json; charset=utf-8", "Content-Disposition": `attachment; filename="turnos-mauro-${f}.json"` },
  });
}

// ---------- pacientes ----------
async function listaPacientes(env) {
  const now = argLocal(new Date(), 0);
  // Pasa a la lista a quienes tengan turnos cargados antes de que existiera esta función
  await env.DB.prepare(`INSERT OR IGNORE INTO pacientes (telefono, nombre, telefono_raw, inicio, creado_at, actualizado_at)
    SELECT telefono, (SELECT nombre FROM turnos t2 WHERE t2.telefono = t.telefono ORDER BY inicio DESC LIMIT 1), MAX(telefono_raw), substr(MIN(inicio), 1, 10), ?1, ?1 FROM turnos t GROUP BY telefono`).bind(new Date().toISOString()).run();
  const { results: ag } = await env.DB.prepare(`SELECT telefono, MAX(telefono_raw) AS telefono_raw,
      (SELECT nombre FROM turnos t2 WHERE t2.telefono = t.telefono ORDER BY inicio DESC LIMIT 1) AS nombre,
      MIN(inicio) AS primero,
      MAX(CASE WHEN inicio < ?1 AND estado NOT IN ('cancelado','ausente') THEN inicio END) AS ultimo,
      MIN(CASE WHEN inicio >= ?1 AND estado NOT IN ('cancelado','atendido','ausente') THEN inicio END) AS proximo,
      SUM(CASE WHEN inicio < ?1 AND estado NOT IN ('cancelado','ausente') THEN 1 ELSE 0 END) AS consultas
    FROM turnos t GROUP BY telefono`).bind(now).all();
  const { results: fichas } = await env.DB.prepare("SELECT telefono, nombre, telefono_raw, deporte, objetivo, inicio, creado_at FROM pacientes").all();
  const map = new Map(ag.map((r) => [r.telefono, { ...r, deporte: "", objetivo: "" }]));
  for (const f of fichas) {
    const r = map.get(f.telefono) || { telefono: f.telefono, telefono_raw: f.telefono_raw, nombre: f.nombre, primero: null, ultimo: null, proximo: null, consultas: 0 };
    map.set(f.telefono, { ...r, nombre: f.nombre || r.nombre, telefono_raw: r.telefono_raw || f.telefono_raw, deporte: f.deporte, objetivo: f.objetivo, alta: f.inicio || f.creado_at?.slice(0, 10) });
  }
  return [...map.values()].map((r) => ({ ...r, alta: r.alta || (r.primero || "").slice(0, 10) })).sort((a, b) => String(a.nombre).localeCompare(String(b.nombre), "es"));
}

async function guardarPaciente(env, tel, b) {
  const cur = await env.DB.prepare("SELECT * FROM pacientes WHERE telefono = ?").bind(tel).first();
  const t = await env.DB.prepare("SELECT nombre, telefono_raw FROM turnos WHERE telefono = ? ORDER BY inicio DESC LIMIT 1").bind(tel).first();
  const val = (k, max) => (b[k] !== undefined ? String(b[k]).trim().slice(0, max) : cur?.[k] ?? "");
  const row = {
    nombre: val("nombre", 80) || t?.nombre || "", telefono_raw: val("telefono_raw", 30) || t?.telefono_raw || tel,
    deporte: val("deporte", 60), objetivo: val("objetivo", 120), inicio: /^\d{4}-\d{2}-\d{2}$/.test(b.inicio || "") ? b.inicio : cur?.inicio || "", notas: val("notas", 4000),
  };
  const now = new Date().toISOString();
  await env.DB.prepare(`INSERT INTO pacientes (telefono, nombre, telefono_raw, deporte, objetivo, inicio, notas, creado_at, actualizado_at) VALUES (?,?,?,?,?,?,?,?,?)
    ON CONFLICT(telefono) DO UPDATE SET nombre=excluded.nombre, telefono_raw=excluded.telefono_raw, deporte=excluded.deporte, objetivo=excluded.objetivo, inicio=excluded.inicio, notas=excluded.notas, actualizado_at=excluded.actualizado_at`)
    .bind(tel, row.nombre, row.telefono_raw, row.deporte, row.objetivo, row.inicio, row.notas, now, now).run();
  // Si cambió el nombre, se actualiza también en sus turnos futuros
  if (b.nombre && t && t.nombre !== row.nombre) await env.DB.prepare("UPDATE turnos SET nombre = ? WHERE telefono = ? AND inicio >= ?").bind(row.nombre, tel, argLocal(new Date(), 0)).run();
}

async function fichaPaciente(env, tel) {
  const alt = tel.startsWith("549") ? "54" + tel.slice(3) : tel;
  const [p, turnos, notas, medidas, mensajes] = await Promise.all([
    env.DB.prepare("SELECT * FROM pacientes WHERE telefono = ?").bind(tel).first(),
    env.DB.prepare("SELECT * FROM turnos WHERE telefono = ? ORDER BY inicio DESC LIMIT 200").bind(tel).all(),
    env.DB.prepare("SELECT id, fecha, texto FROM pac_notas WHERE telefono = ? ORDER BY fecha DESC, creado_at DESC LIMIT 300").bind(tel).all(),
    env.DB.prepare("SELECT id, fecha, peso, grasa, cintura FROM mediciones WHERE telefono = ? ORDER BY fecha, creado_at LIMIT 300").bind(tel).all(),
    env.DB.prepare("SELECT id, tipo, texto, recibido_at FROM mensajes WHERE telefono IN (?, ?) ORDER BY recibido_at DESC LIMIT 50").bind(tel, alt).all(),
  ]);
  const last = turnos.results[0];
  if (!p && !last) return { error: "No existe ese paciente." };
  return {
    paciente: { telefono: tel, nombre: p?.nombre || last?.nombre || "", telefono_raw: p?.telefono_raw || last?.telefono_raw || tel, deporte: p?.deporte || "", objetivo: p?.objetivo || "",
      inicio: p?.inicio || (turnos.results.at(-1)?.inicio || "").slice(0, 10), notas: p?.notas || "" },
    turnos: turnos.results.map((r) => rowToTurno(r, env)), notas: notas.results, mediciones: medidas.results, mensajes: mensajes.results,
  };
}

// ---------- chat ----------
async function verChat(env, tel) {
  const { results } = await env.DB.prepare("SELECT id, tipo, texto, recibido_at, leido, nombre, turno_id FROM mensajes WHERE telefono = ? ORDER BY recibido_at DESC LIMIT 100").bind(tel).all();
  const msgs = results.reverse();
  const entrantes = msgs.filter((x) => x.tipo !== "saliente");
  const ultimo = entrantes.at(-1);
  const t = await env.DB.prepare("SELECT id, nombre, telefono_raw FROM turnos WHERE telefono = ? ORDER BY inicio DESC LIMIT 1").bind(tel).first();
  const p = await env.DB.prepare("SELECT nombre, telefono_raw FROM pacientes WHERE telefono = ?").bind(tel).first().catch(() => null);
  const prox = await env.DB.prepare("SELECT * FROM turnos WHERE telefono = ? AND inicio >= ? AND estado NOT IN ('cancelado','atendido','ausente') ORDER BY inicio LIMIT 1").bind(tel, argLocal(new Date(), 0)).first();
  return {
    telefono: tel, nombre: p?.nombre || t?.nombre || ultimo?.nombre || "", telefono_raw: p?.telefono_raw || t?.telefono_raw || tel, turno_id: t?.id || null,
    mensajes: msgs.map(({ turno_id, nombre, ...x }) => x),
    ventana_hasta: ultimo ? new Date(new Date(ultimo.recibido_at).getTime() + 24 * 3600e3).toISOString() : null,
    proximo: prox ? { id: prox.id, inicio: prox.inicio, estado: prox.estado, tipo: prox.tipo, dia: fmtDay(prox.inicio) } : null,
  };
}

// Mensaje de texto libre (solo dentro de las 24 h desde que el paciente escribió)
async function enviarTexto(env, tel, texto) {
  if (!env.WA_TOKEN || !env.WA_PHONE_ID) return { ok: false, error: "Falta conectar WhatsApp." };
  const send = (to) => fetch(`https://graph.facebook.com/v21.0/${env.WA_PHONE_ID}/messages`, {
    method: "POST", headers: { Authorization: `Bearer ${env.WA_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", to, type: "text", text: { preview_url: false, body: texto } }),
  });
  let res = await send(tel);
  if (!res.ok && tel.startsWith("549")) { const r2 = await send("54" + tel.slice(3)); if (r2.ok) res = r2; }
  const j = await res.json().catch(() => ({}));
  if (!res.ok) return { ok: false, error: j.error?.error_data?.details || j.error?.message || `WhatsApp respondió ${res.status}` };
  return { ok: true, id: j.messages?.[0]?.id };
}


// ================= Notificaciones al celular (Web Push, sin servicios pagos) =================
// Las claves VAPID se generan solas la primera vez y quedan guardadas en la base.
// El aviso viaja vacío; el celular pide al panel cuál fue el último mensaje y lo muestra.
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function vapid(env) {
  const guardada = await kv(env).get("vapid_jwk");
  if (guardada) return JSON.parse(guardada);
  const par = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const v = { priv: await crypto.subtle.exportKey("jwk", par.privateKey), pub: b64u(await crypto.subtle.exportKey("raw", par.publicKey)) };
  await kv(env).put("vapid_jwk", JSON.stringify(v));
  return v;
}
async function jwtVapid(env, aud) {
  const v = await vapid(env);
  const key = await crypto.subtle.importKey("jwk", v.priv, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const enc = (o) => b64u(new TextEncoder().encode(JSON.stringify(o)));
  const data = `${enc({ typ: "JWT", alg: "ES256" })}.${enc({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: `mailto:${env.MAURO_EMAIL || "turnos@example.com"}` })}`;
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(data));
  return { jwt: `${data}.${b64u(sig)}`, pub: v.pub };
}
async function enviarPush(env) {
  const { results } = await env.DB.prepare("SELECT endpoint FROM push_subs").all();
  let enviados = 0;
  for (const { endpoint } of results || []) {
    try {
      const { jwt, pub } = await jwtVapid(env, new URL(endpoint).origin);
      const res = await fetch(endpoint, { method: "POST", headers: { Authorization: `vapid t=${jwt}, k=${pub}`, TTL: "86400", Urgency: "high", "Content-Length": "0" } });
      if (res.status === 404 || res.status === 410) await env.DB.prepare("DELETE FROM push_subs WHERE endpoint = ?").bind(endpoint).run();
      else if (res.ok) enviados++;
      else console.error("Push rechazado:", res.status, await res.text());
    } catch (e) { console.error("Push:", e.stack || e); }
  }
  return enviados;
}
