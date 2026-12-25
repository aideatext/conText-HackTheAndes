/**
 * Los topes de la prueba abierta.
 *
 * conText se deja probar por gente que no es el usuario de diseno -quien revisa
 * planes de negocio, quien escribe un ensayo-, porque es la puerta de entrada a
 * los servicios de AIdeaText. Pero una prueba sin tope deja de ser prueba y se
 * vuelve servicio gratis.
 *
 * Se limita por extension y por turnos, nunca por tiempo de reloj: un
 * cronometro castigaria justo la conducta que conText existe para provocar,
 * que es pensar despacio. La extension y los turnos se cuentan, se ven venir y
 * se dicen de antemano.
 *
 * Esto es distinto del limite por IP (express-rate-limit, en index.ts): aquel
 * frena la rafaga, este frena el volumen.
 */

import type { Idioma } from './idioma.js';

/** Texto plano: ~15.000 caracteres son unas 8 paginas. */
export const MAX_CARACTERES_TEXTO = 15_000;

/** PDF: el mismo tamano, contado en paginas porque de un PDF no sabemos los caracteres. */
export const MAX_PAGINAS_PDF = 8;

/** Turnos de conversacion por sesion. */
export const MAX_TURNOS = 20;

export const CONTACTO = 'first.contact@aideatext.ai';

/** El mismo cierre en los tres mensajes: el tope no es un muro, es una invitacion. */
export function invitaAEscribir(motivo: string, idioma: Idioma = 'es'): string {
  return idioma === 'en'
    ? `${motivo} conText is an open trial. If you need to work with something bigger, write to us at ${CONTACTO}.`
    : `${motivo} conText es una prueba abierta. Si necesitas trabajar con algo mas grande, escribenos a ${CONTACTO}.`;
}

/**
 * El material de ejemplo de la portada (public/recursos/). Quien no tiene nada
 * a mano prueba con esto en un clic. El servidor lo reconoce por el nombre y lo
 * cuenta como 'ejemplo', aparte del material propio: si no, inflaria las cifras.
 */
export const ARCHIVOS_EJEMPLO: Record<Idioma, string> = {
  es: 'conText-ejemplo-pan-duro.txt',
  en: 'conText-example-stale-bread.txt',
};

export function esEjemplo(nombre: string): boolean {
  return (Object.values(ARCHIVOS_EJEMPLO) as string[]).includes(nombre);
}
