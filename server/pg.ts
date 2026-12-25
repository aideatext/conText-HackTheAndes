/**
 * PostgreSQL, cuando DATABASE_URL esta definido. Es el almacen de software
 * abierto: sirve igual en Neon, Supabase o un Postgres propio, sin depender de
 * un proveedor de nube. Entro en diciembre de 2026, cuando la suspension de la
 * cuenta AWS dejo a conText sin DynamoDB (ver docs/despliegue-render.md §6).
 *
 * Dos tablas, que se crean solas al arrancar:
 *   - context_sesiones: una fila por sesion, con `expira_en` (una hora sin
 *     actividad). El barrido de store.ts borra lo vencido junto con su archivo.
 *   - context_uso: los eventos de conteo de uso.ts. No caducan y no llevan el
 *     sessionId (ver la nota al inicio de uso.ts). Desde diciembre de 2026
 *     llevan `visitante`, un seudonimo que cambia cada mes.
 *
 * Si DATABASE_URL esta definido, Postgres manda sobre DynamoDB y Azure.
 */
import pg from 'pg';

const url = process.env.DATABASE_URL?.trim() || null;

export const pool = url
  ? new pg.Pool({
      connectionString: url,
      // Neon y la mayoria de los Postgres administrados exigen TLS.
      ssl: /sslmode=disable/.test(url) ? false : { rejectUnauthorized: false },
      max: 5,
      idleTimeoutMillis: 30_000,
    })
  : null;

if (pool) {
  // Un error del pool (p. ej. Neon suspende el computo tras 5 min sin uso y
  // corta la conexion) no puede tumbar el proceso.
  pool.on('error', (err) => console.warn('[pg] error del pool:', err.message));
  console.log('[pg] PostgreSQL activo');
}

const ESQUEMA = `
CREATE TABLE IF NOT EXISTS context_sesiones (
  session_id  text PRIMARY KEY,
  payload     text        NOT NULL,
  turns       integer     NOT NULL DEFAULT 0,
  nodes       integer     NOT NULL DEFAULT 0,
  updated_at  timestamptz NOT NULL,
  expira_en   timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS context_sesiones_expira ON context_sesiones (expira_en);

CREATE TABLE IF NOT EXISTS context_uso (
  id      bigserial   PRIMARY KEY,
  tipo    text        NOT NULL,
  ref     text,
  detalle text,
  nodos   integer     NOT NULL DEFAULT 0,
  fecha   timestamptz NOT NULL,
  dia     text        NOT NULL
);
CREATE INDEX IF NOT EXISTS context_uso_fecha ON context_uso (fecha);

-- Seudonimo mensual del navegador (ver uso.ts): permite contar personas
-- unicas y retorno sin saber quien es nadie. Aditivo: las filas viejas quedan
-- en NULL y se cuentan como antes.
ALTER TABLE context_uso ADD COLUMN IF NOT EXISTS visitante text;
`;

let preparado: Promise<boolean> | null = null;

/**
 * Se espera antes de cada consulta. Si el esquema no se pudo preparar (Neon
 * despertando, red caida), devuelve false -quien llama cae a memoria- y el
 * siguiente llamado lo vuelve a intentar en vez de quedarse en memoria para
 * siempre.
 */
export function pgListo(): Promise<boolean> {
  if (!pool) return Promise.resolve(false);
  if (!preparado) {
    preparado = pool
      .query(ESQUEMA)
      .then(() => {
        console.log('[pg] tablas context_sesiones y context_uso listas');
        return true;
      })
      .catch((err: any) => {
        console.warn('[pg] no se pudo preparar el esquema; se reintenta en la proxima consulta:', err?.message);
        preparado = null;
        return false;
      });
  }
  return preparado;
}

if (pool) void pgListo();
