// Service worker mínimo para que el panel se pueda instalar como app.
// No guarda nada en caché: siempre pide la versión nueva al servidor (los turnos tienen que estar al día).
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (e) => {
  if (e.request.mode !== "navigate") return;
  e.respondWith(fetch(e.request).catch(() => new Response(
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font:16px system-ui;padding:40px 24px;color:#0e2a3a;background:#eef5f7"><h2>Sin conexión</h2><p>El panel de turnos necesita internet. Revisá la conexión y volvé a abrirlo.</p>',
    { headers: { "Content-Type": "text/html; charset=utf-8" } })));
});

// Aviso de mensaje nuevo: el servidor manda un "toque" vacío y acá se busca qué pasó.
const TITULOS = {
  reprogramar: (n) => `🟠 ${n} pide reprogramar`,
  confirmo: (n) => `✅ ${n} confirmó su turno`,
  texto: (n) => `💬 Mensaje de ${n}`,
};
self.addEventListener("push", (e) => {
  e.waitUntil((async () => {
    let titulo = "Nuevo mensaje de un paciente", cuerpo = "Abrí el panel para verlo.", tag = "turnos";
    try {
      const r = await fetch("/api/push/ultimo", { credentials: "include", cache: "no-store" });
      const m = r.ok ? await r.json() : {};
      if (m.prueba) { titulo = "🔔 Avisos activados"; cuerpo = "Así te van a llegar las confirmaciones y los pedidos de reprogramar."; }
      else if (m.tipo) {
        const quien = m.nombre || (m.telefono ? "+" + m.telefono : "Un paciente");
        titulo = (TITULOS[m.tipo] || TITULOS.texto)(quien);
        cuerpo = m.tipo === "texto" ? String(m.texto || "").slice(0, 140) : "Tocá para abrir el panel.";
        tag = m.tipo === "reprogramar" ? "repro-" + (m.telefono || "") : "msg-" + (m.telefono || "");
      }
    } catch {}
    await self.registration.showNotification(titulo, {
      body: cuerpo, tag, renotify: true, icon: "/admin/icon-192.png", badge: "/admin/icon-192.png",
      vibrate: titulo.startsWith("🟠") ? [200, 100, 200, 100, 300] : [150], data: { url: "/admin/" },
    });
  })());
});
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil((async () => {
    const abiertas = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const panel = abiertas.find((c) => new URL(c.url).pathname.startsWith("/admin"));
    if (panel) { await panel.focus(); panel.postMessage({ tipo: "refrescar" }); }
    else await self.clients.openWindow("/admin/");
  })());
});
