// Funciones puras (sin dependencias de Cloudflare), para poder probarlas con Node.
// Todas las fechas de turnos se guardan en hora de Argentina como "YYYY-MM-DDTHH:MM".

export const TZ = "America/Argentina/Buenos_Aires";
export const OFFSET = "-03:00"; // Argentina no tiene horario de verano

// "YYYY-MM-DDTHH:MM" en hora argentina, desplazado `hours` horas desde `now`.
export function argLocal(now, hours = 0) {
  return new Date(now.getTime() - 3 * 3600e3 + hours * 3600e3).toISOString().slice(0, 16);
}
export function argDate(now, days = 0) { return argLocal(now, days * 24).slice(0, 10); }
export function argHour(now) { return new Date(now.getTime() - 3 * 3600e3).getUTCHours(); }

// Pasa un número argentino al formato de WhatsApp: 549 + área + número (13 dígitos).
// Acepta "280 467-6970", "0280 15 4676970", "+54 9 280 4676970", etc.
export function normalizeAR(raw) {
  let d = String(raw || "").replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  if (d.startsWith("54")) { d = d.slice(2); if (d.startsWith("9")) d = d.slice(1); }
  if (d.startsWith("0")) d = d.slice(1);
  if (d.length === 12) {
    for (const i of [2, 3, 4]) { // saca el "15" que va después del código de área
      if (d.slice(i, i + 2) === "15") { d = d.slice(0, i) + d.slice(i + 2); break; }
    }
  }
  return d.length === 10 ? "549" + d : null;
}

export function firstName(nombre = "") {
  const f = String(nombre).trim().split(/\s+/)[0] || "";
  return f ? f[0].toUpperCase() + f.slice(1).toLowerCase() : "";
}

const DIAS = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
export function fmtDay(local) { // "2026-12-12T10:30" -> "sábado 12/12"
  const [y, m, d] = local.slice(0, 10).split("-").map(Number);
  return `${DIAS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]} ${d}/${m}`;
}
export const fmtTime = (local) => local.slice(11, 16);

export function addMinutes(local, min) {
  const t = new Date(local + ":00Z").getTime() + min * 60e3;
  return new Date(t).toISOString().slice(0, 16);
}

// Fila de la base -> datos para el mensaje
export function rowToTurno(r, env = {}) {
  const online = r.modalidad === "online";
  const lugar = online ? "por videollamada" + (r.meet_link ? `: ${r.meet_link}` : "") : (env.DIRECCION || "el consultorio");
  return {
    id: r.id, inicio: r.inicio, nombre: firstName(r.nombre), completo: r.nombre, tipo: r.tipo || "",
    phone: r.telefono, dia: fmtDay(r.inicio), hora: fmtTime(r.inicio), lugar,
  };
}

export function reminderText(t, env = {}) {
  const pro = env.NOMBRE_PRO || "el Lic. Mauro Merayo";
  const saludo = t.nombre ? `¡Hola ${t.nombre}!` : "¡Hola!";
  const donde = t.lugar.startsWith("por videollamada") ? t.lugar : `en ${t.lugar}`;
  return `${saludo} Te recuerdo tu turno con ${pro} mañana ${t.dia} a las ${t.hora} h, ${donde}. ¿Me confirmás si podés venir? Si necesitás cambiarlo, avisame por acá. ¡Gracias!`;
}
export const waLink = (t, env) => `https://wa.me/${t.phone}?text=${encodeURIComponent(reminderText(t, env))}`;

export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// Validación de lo que manda el panel
export const TIPOS = ["Primera consulta", "Control", "Plan para competencia", "Antropometría"];
export const ESTADOS = ["pendiente", "confirmado", "reprogramar", "cancelado", "atendido", "ausente"];
export function validateTurno(b, partial = false) {
  const out = {}, errs = [];
  const has = (k) => b[k] !== undefined;
  if (!partial || has("nombre")) { const n = String(b.nombre || "").trim(); if (n.length < 2 || n.length > 80) errs.push("Poné el nombre del paciente."); out.nombre = n; }
  if (!partial || has("telefono")) {
    const raw = String(b.telefono || "").trim(), n = normalizeAR(raw);
    if (!n) errs.push("El WhatsApp no parece un número argentino válido (ej.: 280 467-6970)."); out.telefono = n; out.telefono_raw = raw;
  }
  if (!partial || has("inicio")) { const i = String(b.inicio || ""); if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(i)) errs.push("Elegí fecha y hora."); out.inicio = i; }
  if (!partial || has("duracion")) { const d = Number(b.duracion || 45); if (!(d >= 10 && d <= 240)) errs.push("Duración inválida."); out.duracion = Math.round(d); }
  if (!partial || has("tipo")) out.tipo = String(b.tipo || TIPOS[0]).slice(0, 60);
  if (!partial || has("modalidad")) out.modalidad = b.modalidad === "online" ? "online" : "presencial";
  if (!partial || has("notas")) out.notas = String(b.notas || "").slice(0, 1000);
  if (has("estado")) { if (!ESTADOS.includes(b.estado)) errs.push("Estado inválido."); out.estado = b.estado; }
  return { data: out, errors: errs };
}

// ¿Se pisan dos turnos?
export function overlaps(a, b) {
  return a.inicio < addMinutes(b.inicio, b.duracion) && b.inicio < addMinutes(a.inicio, a.duracion);
}

// Mail diario para Mauro (modo asistido)
export function digestHtml(date, turnos, env, panelUrl) {
  const rows = turnos.map((t) => `
    <tr><td style="padding:14px 0;border-bottom:1px solid #d3e5e6">
      <div style="font:600 18px Arial,sans-serif;color:#10282e">${esc(t.hora)} h · ${esc(t.completo)}</div>
      <div style="font:14px Arial,sans-serif;color:#4f6b70;margin:4px 0 10px">${esc(t.tipo)} · ${esc(t.lugar)} · +${esc(t.phone)}</div>
      <a href="${esc(waLink(t, env))}" style="display:inline-block;background:#25d366;color:#fff;text-decoration:none;font:bold 15px Arial,sans-serif;padding:12px 18px;border-radius:24px">Enviar recordatorio por WhatsApp</a>
    </td></tr>`).join("");
  return `<!DOCTYPE html><html><body style="margin:0;background:#e8f3f3;padding:24px">
  <table width="100%" style="max-width:560px;margin:0 auto;background:#fff;border-radius:16px;padding:24px" cellpadding="0" cellspacing="0"><tr><td>
  <div style="font:bold 22px Arial,sans-serif;color:#1f6f8b">Turnos de mañana</div>
  <div style="font:15px Arial,sans-serif;color:#4f6b70;margin:4px 0 12px">${esc(fmtDay(date + "T12:00"))} · ${turnos.length} ${turnos.length === 1 ? "turno" : "turnos"}</div>
  <table width="100%" cellpadding="0" cellspacing="0">${rows}</table>
  <p style="font:13px Arial,sans-serif;color:#4f6b70;margin-top:24px">Cada botón abre el chat del paciente en tu WhatsApp con el mensaje ya escrito: solo tocás enviar.${panelUrl ? ` También podés hacerlo desde el <a href="${esc(panelUrl)}" style="color:#1f6f8b">panel</a>.` : ""}</p>
  </td></tr></table></body></html>`;
}

// Mail MIME simple en UTF-8
export function mime({ from, to, subject, html, domain }) {
  const b64 = (s) => {
    const bytes = new TextEncoder().encode(s);
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  };
  return [
    `From: ${from}`, `To: ${to}`, `Subject: =?UTF-8?B?${b64(subject)}?=`,
    `Message-ID: <${crypto.randomUUID()}@${domain}>`, `Date: ${new Date().toUTCString()}`,
    "MIME-Version: 1.0", "Content-Type: text/html; charset=UTF-8", "Content-Transfer-Encoding: base64",
    "", b64(html).replace(/.{76}/g, "$&\r\n"), "",
  ].join("\r\n");
}

// Plantilla de WhatsApp (modo automático)
export function templatePayload(t, env = {}) {
  // Plantilla de prueba de Meta (sin variables): sirve para probar la conexión antes de aprobar la propia
  if ((env.WA_TEMPLATE || "") === "hello_world") {
    return { messaging_product: "whatsapp", to: t.phone, type: "template", template: { name: "hello_world", language: { code: "en_US" } } };
  }
  return {
    messaging_product: "whatsapp", to: t.phone, type: "template",
    template: {
      name: env.WA_TEMPLATE || "recordatorio_turno", language: { code: env.WA_LANG || "es_AR" },
      components: [
        { type: "body", parameters: [t.nombre || "-", t.dia, t.hora, t.lugar].map((text) => ({ type: "text", text })) },
        { type: "button", sub_type: "quick_reply", index: "0", parameters: [{ type: "payload", payload: `OK|${t.id}` }] },
        { type: "button", sub_type: "quick_reply", index: "1", parameters: [{ type: "payload", payload: `REPRO|${t.id}` }] },
      ],
    },
  };
}
