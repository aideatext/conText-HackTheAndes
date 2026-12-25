/**
 * La medicion de uso que sobrevive al olvido.
 *
 * El contador publico vivia de contar las filas de la tabla de sesiones, y
 * como las sesiones caducan a los 7 dias el numero bajaba solo: justo lo que
 * se queria usar como evidencia de traccion se autodestruia. Aqui se anota que
 * algo paso -nunca que se dijo- en una tabla aparte que el barrido no toca.
 *
 * Lo que NO se guarda, a proposito:
 *
 *   - el sessionId. Si se guardara, "Borrar todo" dejaria un rastro atado al
 *     id que el navegador del usuario todavia tiene en localStorage, y la
 *     promesa de la portada seria falsa por un tecnicismo.
 *   - el texto, el resumen, el nombre del archivo. Nada del contenido.
 *
 * Un evento de aqui es una marca de conteo: no se puede volver desde el a
 * ninguna persona ni a ninguna conversacion.
 *
 * El `ref` es lo unico que distingue de donde vino alguien, y es una etiqueta
 * que viaja en el enlace de invitacion (?ref=plan-negocio), no un dato suyo.
 *
 * El `visitante` (desde diciembre de 2026) existe para contar PERSONAS y no
 * visitas, y saber si alguien vuelve: sin el, la misma persona recargando diez
 * veces eran diez "inicios". Como se hace sin romper la promesa:
 *
 *   - El navegador inventa un numero al azar (crypto.randomUUID) y lo guarda en
 *     localStorage. No sale de la IP, ni de la huella del navegador, ni de nada
 *     de la persona: es una tirada de dados.
 *   - Ese numero NUNCA se guarda. Se guarda un seudonimo: HMAC-SHA256 del
 *     numero con una sal secreta (USO_SAL) y el MES. Cambia cada mes, asi que
 *     no se puede seguir a nadie de un mes a otro, y sin la sal no se puede
 *     recalcular ni aun teniendo el numero.
 *   - "Borrar todo" tira el numero del navegador. Lo ya contado queda atado a un
 *     seudonimo que ya nadie puede reproducir.
 *
 * Con eso se puede decir "N personas este mes, M volvieron otro dia", y nada
 * mas: ni quien, ni que dijo.
 */
import { TableClient } from '@azure/data-tables';
import { DefaultAzureCredential } from '@azure/identity';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { Request, RequestHandler } from 'express';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { pgListo, pool } from './pg.js';

/**
 * Con PostgreSQL (DATABASE_URL) los eventos van a la tabla `context_uso`, que
 * el barrido de sesiones no toca. Si esta definido, manda sobre los otros dos.
 *
 * En AWS los eventos van a la MISMA tabla que las sesiones (DYNAMODB_TABLE),
 * con clave `uso#<fecha>#<id>` y SIN `expiraEn`: el TTL no los toca, asi que
 * el conteo no caduca. Una sola tabla = un solo permiso para el usuario de Render.
 */
const tablaDynamo = pool ? null : process.env.DYNAMODB_TABLE?.trim() || null;
const dynamo = tablaDynamo ? DynamoDBDocumentClient.from(new DynamoDBClient({})) : null;
const PREFIJO_USO = 'uso#';

export type TipoEvento =
  /** Alguien abrio conText y se le creo una sesion. Incluye rebotes y rastreadores. */
  | 'inicio'
  /** Primer turno de una sesion: aqui empieza el uso de verdad. */
  | 'conversa'
  /** Cada turno de conversacion. */
  | 'turno'
  /** Subio material. El detalle dice si fue foto, pdf o texto. */
  | 'material'
  /** Pulso "Borrar todo". */
  | 'borrado'
  /** Choco con un tope de la prueba. El detalle dice con cual. */
  | 'tope'
  /** Descargo un archivo. El detalle dice cual: xml, png o pdf. */
  | 'descarga'
  /** Subio un XML (o JSON viejo) para continuar una conversacion. */
  | 'retoma';

export interface Evento {
  tipo: TipoEvento;
  ref: string | null;
  /** Seudonimo mensual del navegador (ver la nota del inicio). Null en lo anterior a dic-2026. */
  visitante: string | null;
  detalle: string | null;
  /** Ideas nuevas que dejo ese turno, para que el contador de ideas tampoco caduque. */
  nodos: number;
  fecha: string;
  dia: string;
}

const PARTITION = 'uso';
const TABLA = 'uso';

const memoria: Evento[] = [];

let table: TableClient | null = null;
let tableReady: Promise<void> | null = null;

const endpoint = pool ? undefined : process.env.AZURE_TABLES_ENDPOINT?.trim();
if (pool) {
  console.log('[uso] medicion perpetua en PostgreSQL');
} else if (tablaDynamo) {
  console.log('[uso] medicion perpetua en DynamoDB');
} else if (endpoint) {
  table = new TableClient(endpoint, TABLA, new DefaultAzureCredential());
  tableReady = table
    .createTable()
    .catch((err: any) => {
      if (err?.statusCode !== 409) {
        console.warn('[uso] no se pudo crear la tabla, se mide en memoria:', err?.message);
        table = null;
      }
    })
    .then(() => {
      if (table) console.log('[uso] medicion perpetua activa');
    });
} else {
  console.log('[uso] sin AZURE_TABLES_ENDPOINT: la medicion vive solo en memoria');
}

/**
 * El detalle de uso solo lo ve quien trae el token, y sin token configurado la
 * ruta no existe: mismo criterio que la ruta de pago de Qatom.
 */
const tokenUso = process.env.USO_TOKEN?.trim();

if (!tokenUso) {
  console.log('[uso] sin USO_TOKEN: /api/uso queda cerrada');
}

export const guardiaUso: RequestHandler = (req, res, next) => {
  const recibido = (req.get('authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  if (!tokenUso || recibido !== tokenUso) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  next();
};

/**
 * La sal del seudonimo. Sin USO_SAL se inventa una al arrancar: el conteo de
 * personas sigue siendo anonimo, pero se parte en cada reinicio (la misma
 * persona contaria dos veces). Por eso conviene definirla en Render.
 */
const sal = process.env.USO_SAL?.trim() || randomBytes(32).toString('hex');
if (!process.env.USO_SAL?.trim()) {
  console.log('[uso] sin USO_SAL: el conteo de personas unicas se reinicia con cada arranque');
}

export const CABECERA_VISITANTE = 'x-visitante';
const FORMA_VISITANTE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** El seudonimo de un numero de navegador en un mes dado ('2026-12'). */
export function seudonimo(numero: string, mes: string): string {
  return createHmac('sha256', `${sal}|${mes}`).update(numero.toLowerCase()).digest('hex').slice(0, 16);
}

/**
 * El seudonimo de quien hace la peticion, o null si el navegador no mando un
 * numero con forma de UUID (rastreadores, versiones viejas de la pagina).
 */
export function visitanteDe(req: Request): string | null {
  const numero = String(req.get(CABECERA_VISITANTE) ?? '').trim();
  if (!FORMA_VISITANTE.test(numero)) return null;
  return seudonimo(numero, new Date().toISOString().slice(0, 7));
}

/** Un `ref` es una etiqueta de campana, no un dato de nadie: se normaliza duro. */
export function limpiaRef(valor: unknown): string | null {
  if (typeof valor !== 'string') return null;
  const ref = valor
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9-]/g, '')
    .slice(0, 24);
  return ref || null;
}

/**
 * Anota un evento. No devuelve error nunca: medir no puede romper lo medido,
 * asi que quien llama hace `void anota(...)` y sigue.
 */
export async function anota(
  tipo: TipoEvento,
  opts: { ref?: string | null; detalle?: string | null; nodos?: number; visitante?: string | null } = {},
): Promise<void> {
  const ahora = new Date();
  const evento: Evento = {
    tipo,
    ref: opts.ref ?? null,
    visitante: opts.visitante ?? null,
    detalle: opts.detalle ?? null,
    nodos: opts.nodos ?? 0,
    fecha: ahora.toISOString(),
    dia: ahora.toISOString().slice(0, 10),
  };

  if (pool) {
    // Si Postgres no responde, el evento se queda en memoria: medir no rompe nada.
    if (!(await pgListo())) {
      memoria.push(evento);
      return;
    }
    try {
      await pool.query(
        'INSERT INTO context_uso (tipo, ref, detalle, nodos, fecha, dia, visitante) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        [evento.tipo, evento.ref, evento.detalle, evento.nodos, evento.fecha, evento.dia, evento.visitante],
      );
    } catch (err: any) {
      console.warn('[uso] Postgres: no se pudo anotar el evento:', err?.message);
      memoria.push(evento);
    }
    return;
  }

  if (dynamo && tablaDynamo) {
    try {
      await dynamo.send(
        new PutCommand({
          TableName: tablaDynamo,
          Item: { sessionId: `${PREFIJO_USO}${evento.fecha}#${randomUUID()}`, ...evento },
        }),
      );
    } catch (err: any) {
      console.warn('[uso] DynamoDB: no se pudo anotar el evento:', err?.message);
      memoria.push(evento);
    }
    return;
  }

  if (!table) {
    memoria.push(evento);
    return;
  }

  try {
    await tableReady;
    await table.createEntity({
      partitionKey: PARTITION,
      // El id aleatorio evita que dos turnos del mismo milisegundo se pisen.
      rowKey: `${evento.fecha}-${randomUUID()}`,
      ...evento,
    });
  } catch (err: any) {
    console.warn('[uso] no se pudo anotar el evento:', err?.message);
    // Que un fallo de la tabla no borre el dato: se queda en memoria hasta el
    // proximo reinicio, que es mas de lo que se tenia antes.
    memoria.push(evento);
  }
}

interface Conteo {
  inicios: number;
  conversaron: number;
  turnos: number;
  materiales: number;
  borrados: number;
  topes: number;
  nodos: number;
  /** Archivos XML descargados: lo que permite continuar una conversacion. */
  xml: number;
  png: number;
  pdf: number;
  retomas: number;
  /** Seudonimos distintos que hicieron algo. Solo cuenta eventos con visitante. */
  personas: number;
}

const vacio = (): Conteo => ({
  inicios: 0,
  conversaron: 0,
  turnos: 0,
  materiales: 0,
  borrados: 0,
  topes: 0,
  nodos: 0,
  xml: 0,
  png: 0,
  pdf: 0,
  retomas: 0,
  personas: 0,
});

function suma(c: Conteo, e: Evento): void {
  if (e.tipo === 'inicio') c.inicios++;
  else if (e.tipo === 'conversa') c.conversaron++;
  else if (e.tipo === 'turno') c.turnos++;
  else if (e.tipo === 'material') c.materiales++;
  else if (e.tipo === 'borrado') c.borrados++;
  else if (e.tipo === 'tope') c.topes++;
  else if (e.tipo === 'retoma') c.retomas++;
  else if (e.tipo === 'descarga') {
    if (e.detalle === 'xml') c.xml++;
    else if (e.detalle === 'png') c.png++;
    else if (e.detalle === 'pdf') c.pdf++;
  }
  c.nodos += e.nodos ?? 0;
}

async function todos(): Promise<Evento[]> {
  if (pool) {
    if (!(await pgListo())) return [...memoria];
    try {
      const r = await pool.query<{
        tipo: TipoEvento; ref: string | null; detalle: string | null; nodos: number; fecha: Date; dia: string;
        visitante: string | null;
      }>('SELECT tipo, ref, detalle, nodos, fecha, dia, visitante FROM context_uso ORDER BY fecha');
      const filas: Evento[] = r.rows.map((e) => ({
        tipo: e.tipo,
        ref: e.ref,
        visitante: e.visitante,
        detalle: e.detalle,
        nodos: e.nodos,
        fecha: new Date(e.fecha).toISOString(),
        dia: e.dia,
      }));
      return [...filas, ...memoria];
    } catch (err: any) {
      console.warn('[uso] Postgres: no se pudieron leer los eventos:', err?.message);
      return [...memoria];
    }
  }
  if (dynamo && tablaDynamo) {
    try {
      const filas: Evento[] = [];
      let inicio: Record<string, unknown> | undefined;
      do {
        const r = await dynamo.send(
          new ScanCommand({
            TableName: tablaDynamo,
            FilterExpression: 'begins_with(sessionId, :p)',
            ExpressionAttributeValues: { ':p': PREFIJO_USO },
            ExclusiveStartKey: inicio,
          }),
        );
        for (const e of (r.Items ?? []) as Evento[]) {
          filas.push({ tipo: e.tipo, ref: e.ref ?? null, visitante: e.visitante ?? null, detalle: e.detalle ?? null,
                       nodos: e.nodos ?? 0, fecha: e.fecha, dia: e.dia });
        }
        inicio = r.LastEvaluatedKey;
      } while (inicio);
      return [...filas, ...memoria];
    } catch (err: any) {
      console.warn('[uso] DynamoDB: no se pudieron leer los eventos:', err?.message);
      return [...memoria];
    }
  }
  if (!table) return [...memoria];
  try {
    await tableReady;
    const filas: Evento[] = [];
    for await (const e of table.listEntities<Evento>({
      queryOptions: { filter: `PartitionKey eq '${PARTITION}'` },
    })) {
      filas.push({
        tipo: e.tipo,
        ref: e.ref ?? null,
        visitante: e.visitante ?? null,
        detalle: e.detalle ?? null,
        nodos: e.nodos ?? 0,
        fecha: e.fecha,
        dia: e.dia,
      });
    }
    return [...filas, ...memoria];
  } catch (err: any) {
    console.warn('[uso] no se pudieron leer los eventos:', err?.message);
    return [...memoria];
  }
}

/** Los cuatro numeros del contador publico, ya sin caducidad. */
export async function totalesPublicos() {
  const c = vacio();
  for (const e of await todos()) suma(c, e);
  return {
    sesiones: c.inicios,
    sesionesConTurnos: c.conversaron,
    turnos: c.turnos,
    nodos: c.nodos,
    descargasXml: c.xml,
    descargasPng: c.png,
    descargasPdf: c.pdf,
    retomas: c.retomas,
  };
}

/**
 * El detalle que no es publico: de donde vino cada quien y que dia.
 * Los `ref` son nombres de campana, y decir en el pie de la web a quien se
 * invito seria contar de mas.
 */
export async function resumenDeUso() {
  const eventos = await todos();
  eventos.sort((a, b) => a.fecha.localeCompare(b.fecha));

  const total = vacio();
  const porRef = new Map<string, Conteo>();
  const porDia = new Map<string, Conteo>();
  const materialesPorTipo: Record<string, number> = {};
  const topesPorTipo: Record<string, number> = {};

  // Personas unicas por grupo. Un seudonimo cambia cada mes, asi que el total
  // historico es la suma de personas-mes, no de personas.
  const personasDe = new Map<Conteo, Set<string>>();
  const anotaPersona = (c: Conteo, v: string | null) => {
    if (!v) return;
    if (!personasDe.has(c)) personasDe.set(c, new Set());
    personasDe.get(c)!.add(v);
  };

  /** Por mes y por seudonimo: lo que hizo esa persona ese mes. */
  const porMesPersona = new Map<string, Map<string, { dias: Set<string>; conversa: boolean; turnos: number; material: boolean; materialPropio: boolean; xml: boolean }>>();

  for (const e of eventos) {
    suma(total, e);
    anotaPersona(total, e.visitante);

    const ref = e.ref ?? 'sin-ref';
    if (!porRef.has(ref)) porRef.set(ref, vacio());
    suma(porRef.get(ref)!, e);
    anotaPersona(porRef.get(ref)!, e.visitante);

    if (!porDia.has(e.dia)) porDia.set(e.dia, vacio());
    suma(porDia.get(e.dia)!, e);
    anotaPersona(porDia.get(e.dia)!, e.visitante);

    if (e.tipo === 'material' && e.detalle) {
      materialesPorTipo[e.detalle] = (materialesPorTipo[e.detalle] ?? 0) + 1;
    }
    if (e.tipo === 'tope' && e.detalle) {
      topesPorTipo[e.detalle] = (topesPorTipo[e.detalle] ?? 0) + 1;
    }

    if (e.visitante) {
      const mes = e.dia.slice(0, 7);
      if (!porMesPersona.has(mes)) porMesPersona.set(mes, new Map());
      const delMes = porMesPersona.get(mes)!;
      if (!delMes.has(e.visitante)) {
        delMes.set(e.visitante, { dias: new Set(), conversa: false, turnos: 0, material: false, materialPropio: false, xml: false });
      }
      const p = delMes.get(e.visitante)!;
      p.dias.add(e.dia);
      if (e.tipo === 'conversa') p.conversa = true;
      if (e.tipo === 'turno') p.turnos++;
      if (e.tipo === 'material') {
        p.material = true;
        if (e.detalle !== 'ejemplo') p.materialPropio = true;
      }
      if (e.tipo === 'descarga' && e.detalle === 'xml') p.xml = true;
    }
  }

  for (const [c, set] of personasDe) c.personas = set.size;

  /**
   * Las cifras de traccion, por mes. "Sesion completa" = subio material propio
   * (no el ejemplo) y conversaron al menos 3 turnos ese mes. "Volvieron" = la
   * misma persona aparecio en 2 o mas dias distintos del mes.
   */
  const personasPorMes = Object.fromEntries(
    [...porMesPersona].map(([mes, gente]) => {
      const lista = [...gente.values()];
      const cuenta = (f: (p: (typeof lista)[number]) => boolean) => lista.filter(f).length;
      return [
        mes,
        {
          personas: lista.length,
          conversaron: cuenta((p) => p.conversa),
          conTresTurnos: cuenta((p) => p.turnos >= 3),
          conMaterial: cuenta((p) => p.material),
          conMaterialPropio: cuenta((p) => p.materialPropio),
          sesionCompleta: cuenta((p) => p.materialPropio && p.turnos >= 3),
          volvieron: cuenta((p) => p.dias.size >= 2),
          descargaronXml: cuenta((p) => p.xml),
        },
      ];
    }),
  );

  return {
    desde: eventos[0]?.fecha ?? null,
    hasta: eventos[eventos.length - 1]?.fecha ?? null,
    total,
    porRef: Object.fromEntries(porRef),
    porDia: Object.fromEntries(porDia),
    personasPorMes,
    materialesPorTipo,
    topesPorTipo,
    persistencia: pool ? 'postgres' : tablaDynamo ? 'dynamodb' : table ? 'azure-table-storage' : 'memoria',
  };
}
