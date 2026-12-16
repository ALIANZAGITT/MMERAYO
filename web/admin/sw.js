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
