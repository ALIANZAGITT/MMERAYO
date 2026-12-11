-- Base de datos de turnos (Cloudflare D1, gratis)
-- Crear con: npx wrangler d1 execute mauro-turnos --remote --file=schema.sql

CREATE TABLE IF NOT EXISTS turnos (
  id TEXT PRIMARY KEY,
  nombre TEXT NOT NULL,
  telefono TEXT NOT NULL,            -- normalizado para WhatsApp: 549 + área + número
  telefono_raw TEXT NOT NULL,        -- como lo escribió Mauro
  inicio TEXT NOT NULL,              -- hora de Argentina, "YYYY-MM-DDTHH:MM"
  duracion INTEGER NOT NULL DEFAULT 45,
  tipo TEXT NOT NULL DEFAULT 'Primera consulta',
  modalidad TEXT NOT NULL DEFAULT 'presencial',  -- presencial | online
  notas TEXT NOT NULL DEFAULT '',
  estado TEXT NOT NULL DEFAULT 'pendiente',      -- pendiente | confirmado | reprogramar | cancelado | atendido | ausente
  recordatorio_at TEXT,              -- cuándo se mandó el recordatorio (UTC)
  gcal_id TEXT,                      -- id del evento en Google Calendar (si está activado)
  meet_link TEXT,
  creado_at TEXT NOT NULL,
  actualizado_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_turnos_inicio ON turnos (inicio);
CREATE INDEX IF NOT EXISTS idx_turnos_telefono ON turnos (telefono);
