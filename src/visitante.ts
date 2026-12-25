/**
 * El numero al azar de este navegador, para contar personas y no visitas.
 *
 * Es una tirada de dados (crypto.randomUUID), no sale de nada de la persona.
 * El servidor no lo guarda: guarda un seudonimo que cambia cada mes (ver
 * server/uso.ts). "Borrar todo" lo tira, y la siguiente visita estrena otro.
 */
const CLAVE = 'context.visitante';

function nuevo(): string {
  const c: Crypto = globalThis.crypto;
  if (typeof c.randomUUID === 'function') return c.randomUUID();
  // Navegadores viejos: un UUID v4 hecho a mano con getRandomValues.
  const b = c.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function visitante(): string | null {
  try {
    let v = localStorage.getItem(CLAVE);
    if (!v) {
      v = nuevo();
      localStorage.setItem(CLAVE, v);
    }
    return v;
  } catch {
    // Sin localStorage (modo privado estricto): no se cuenta como persona.
    return null;
  }
}

export function olvidarVisitante(): void {
  try {
    localStorage.removeItem(CLAVE);
  } catch {
    /* nada que olvidar */
  }
}
