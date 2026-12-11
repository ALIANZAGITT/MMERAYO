# Web + panel de turnos + recordatorios · Lic. Mauro Merayo

Todo corre en **un solo Worker de Cloudflare, en el plan gratis**. El único gasto es el dominio `.com.ar` (por año, en nic.ar).

| Pieza | Dónde corre | Costo |
|---|---|---|
| Web pública (`web/index.html`) | Cloudflare Workers (archivos estáticos) | Gratis |
| Panel de turnos (`web/admin/`) | Mismo Worker | Gratis |
| Base de datos de turnos | Cloudflare D1 | Gratis (hasta 5 GB) |
| Recordatorios (tarea cada hora) | Cron de Cloudflare Workers | Gratis |
| Mail diario a Mauro | Cloudflare Email Routing | Gratis |
| Dominio `.com.ar` | nic.ar | Pago anual |
| *(Opcional)* Copiar turnos a Google Calendar | API de Google | Gratis |
| *(Opcional)* WhatsApp automático | API de WhatsApp de Meta | Meta cobra cada mensaje |

## Cómo lo usa Mauro

Entra a **`tudominio.com.ar/admin`** con su contraseña (desde el celular o la compu).

- **Nuevo turno:** paciente, WhatsApp, fecha, hora, duración, tipo (primera consulta, control, plan para competencia, antropometría), presencial u online, y notas.
  - Si el paciente ya vino antes, al escribir el nombre lo sugiere y completa el WhatsApp.
  - Si el horario se pisa con otro turno, avisa y deja guardar igual.
  - Si el número no es válido, avisa antes de guardar (acepta 280 467-6970, 0280 15 4676970, +54 9 280…).
- **Semana:** los 7 días en columnas, con cada turno, su horario y su estado. En el celular arranca en el día de hoy.
- **Mes:** la grilla del mes con los turnos de cada día. Tocando un día, abre esa semana.
- **Recordatorios:** los turnos de hoy y de mañana, con botones para enviar el recordatorio y para marcar si el paciente confirmó o pide reprogramar.
- **Estados de cada turno:** pendiente, confirmado, pide reprogramar, atendido, ausente o cancelado.

### Cómo se activan los recordatorios

Al cargar un turno, el recordatorio queda programado solo para el día anterior.

- **Modo asistido (gratis, el que viene activado):**
  - A las 18 h le llega a Mauro un mail con los turnos de mañana, con un botón de WhatsApp por paciente.
  - Lo mismo está en la pestaña **Recordatorios** del panel.
  - Al tocar el botón, se abre el chat del paciente en su WhatsApp con el mensaje escrito, y el turno queda marcado como "recordatorio enviado".
- **Modo automático (opcional, Meta cobra cada mensaje):**
  - El recordatorio sale solo 24 h antes, con dos botones: *Confirmo* y *Necesito reprogramar*.
  - La respuesta del paciente cambia el estado del turno en el panel.
  - Si pide reprogramar, a Mauro le llega un mail.

Mensaje que recibe el paciente:

> ¡Hola Valentina! Te recuerdo tu turno con el Lic. Mauro Merayo mañana sábado 12/12 a las 10:30 h, en el consultorio. ¿Me confirmás si podés venir? Si necesitás cambiarlo, avisame por acá. ¡Gracias!

---

## Puesta en marcha (una sola vez)

Necesitás una cuenta gratis de Cloudflare y Node.js instalado en tu compu.

### 1. Dominio
1. Registrá el dominio en **nic.ar**, a nombre de Mauro, con su clave fiscal.
2. En Cloudflare: **Add a domain → plan Free**. Te da dos *nameservers*.
3. En nic.ar → **Delegar** → pegá esos nameservers. Puede tardar hasta un día.

### 2. Mail
1. Cloudflare → tu dominio → **Email → Email Routing → Enable**.
2. **Destination addresses → Add** `mauromerayo@hotmail.com`. **Mauro tiene que tocar el link de verificación** que le llega.

### 3. Base de datos y subida
En una terminal, dentro de esta carpeta:

```bash
npx wrangler login
npx wrangler d1 create mauro-turnos                 # copiá el database_id en wrangler.toml
npx wrangler d1 execute mauro-turnos --remote --file=schema.sql
npx wrangler kv namespace create STORE              # copiá el id en wrangler.toml
npx wrangler secret put ADMIN_PASSWORD              # la contraseña del panel de Mauro
npx wrangler deploy
```

Antes del `deploy`, en `wrangler.toml` cambiá `SITE_URL` y `FROM_EMAIL` por tu dominio, y `DIRECCION` por la dirección del consultorio.

### 4. Conectar el dominio
Cloudflare → **Workers & Pages → mauro-merayo → Settings → Domains & Routes → Add → Custom domain**: agregá `tudominio.com.ar` y `www.tudominio.com.ar`.

### 5. Probar
1. Entrá a `tudominio.com.ar/admin`, cargá un turno de prueba para mañana con tu propio WhatsApp, y fijate que aparezca en Semana, Mes y Recordatorios.
2. Tocá "Enviar recordatorio" y revisá que se abra tu WhatsApp con el mensaje.
3. El mail de las 18 h llega solo. La primera vez, si cae en *Correo no deseado* de Hotmail, que Mauro lo marque como "No es correo no deseado".

Para ver el panel sin instalar nada, abrí `web/admin/index.html#demo`: funciona con turnos de ejemplo.

---

## Ajustes en `wrangler.toml`
| Variable | Para qué |
|---|---|
| `DIGEST_HOUR` | Hora del mail diario (Argentina). Por defecto 18. |
| `DURACION` | Duración por defecto de un turno, en minutos. |
| `DIRECCION` | Dirección que aparece en el mensaje de los turnos presenciales. |
| `NOMBRE_PRO` | Cómo se nombra a Mauro en el mensaje. |
| `GCAL_SYNC` | `true` para copiar cada turno a su Google Calendar (ver abajo). |
| `MODE` | `asistido` (gratis) o `automatico`. |

Después de cambiar algo: `npx wrangler deploy`.

## Opcional: copiar los turnos a Google Calendar
Sirve para que los turnos del panel le aparezcan a Mauro también en el calendario del celular. Si el turno es online, el evento se crea con link de Meet.

1. console.cloud.google.com → nuevo proyecto → habilitar **Google Calendar API**.
2. **Pantalla de consentimiento:** tipo Externo, con el permiso `.../auth/calendar.events`.
3. **Publicar → En producción.** Si queda en "Prueba", Google corta la conexión cada 7 días. No hace falta verificarla, porque la usa una sola persona. Mauro va a ver "app no verificada" y tiene que tocar **Avanzado → Ir a**.
4. **Credenciales → ID de cliente OAuth → Aplicación web.** URI de redirección: `https://tudominio.com.ar/oauth/callback`.
5. Cargá los datos:
   ```bash
   npx wrangler secret put GOOGLE_CLIENT_ID
   npx wrangler secret put GOOGLE_CLIENT_SECRET
   ```
   Después, en `wrangler.toml`, poné `GCAL_SYNC = "true"` y hacé `npx wrangler deploy`.
6. En el panel aparece el botón **Conectar Google Calendar**: Mauro lo toca y acepta.

## Opcional: WhatsApp automático
1. Mauro tiene que usar **WhatsApp Business** y abrir la app al menos cada 13 días.
2. En developers.facebook.com: crear una app de tipo Business, agregar WhatsApp y conectar su número **con coexistencia** (así sigue usando la app en el celular). Cargar una tarjeta para pagar los mensajes.
3. Crear la plantilla **`recordatorio_turno`**, categoría **Utilidad**, idioma **Español (ARG)**:
   - Cuerpo: `Hola {{1}}, te recordamos tu turno con el Lic. Mauro Merayo el {{2}} a las {{3}} h, {{4}}. ¿Nos confirmás si podés asistir?`
   - Botones de respuesta rápida, en este orden: `Confirmo` y `Necesito reprogramar`.
4. Webhook: `https://tudominio.com.ar/whatsapp`, con un token de verificación inventado por vos, suscripto a `messages`.
5. Cargá los datos:
   ```bash
   npx wrangler secret put WA_TOKEN
   npx wrangler secret put WA_PHONE_ID
   npx wrangler secret put WA_APP_SECRET
   npx wrangler secret put WA_VERIFY_TOKEN
   ```
   Después, en `wrangler.toml`, poné `MODE = "automatico"` y hacé `npx wrangler deploy`.

## Archivos
- `web/index.html`: la web pública.
- `web/admin/index.html`: el panel.
- `src/worker.js`: la API del panel, el login, los recordatorios, el webhook de WhatsApp y Google Calendar.
- `src/lib.js`: la lógica (números argentinos, mensajes, validaciones, superposición de turnos).
- `schema.sql`: la tabla de turnos.
- `wrangler.toml`: la configuración.
