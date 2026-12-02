/**
 * @fileoverview Trazabilidad distribuida con `AsyncLocalStorage` (`node:async_hooks`).
 *
 * NOTA PEDAGÓGICA DE ARQUITECTURA:
 * ¿Por qué usar `AsyncLocalStorage` en lugar de pasar `correlationId` como parámetro
 * a cada función de la aplicación?
 *
 * 1. Evita "prop drilling" en el backend: contaminar firmas de 30 funciones con
 *    `(arg1, arg2, correlationId)` acopla la lógica de negocio a observabilidad.
 * 2. En Node.js (single-threaded con I/O concurrente), cientos de peticiones se
 *    intercalan en el Event Loop. Una variable global se sobrescribiría entre
 *    peticiones (fuga de contexto). `AsyncLocalStorage` actúa como un *Thread-Local
 *    Storage* asíncrono nativo: V8/Node propaga el almacén automáticamente a través
 *    de `Promises`, `async/await`, `setTimeout` y callbacks de red.
 * 3. Permite reconstruir el recorrido exacto de un webhook en logs centralizados
 *    (Datadog, Grafana Loki, CloudWatch) filtrando por un único `correlationId`.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

/**
 * @typedef {Readonly<{
 *   correlationId: string,
 *   operation?: string,
 *   metadata?: Readonly<Record<string, unknown>>,
 * }>} CorrelationStore
 */

/** @type {AsyncLocalStorage<CorrelationStore>} */
const storage = new AsyncLocalStorage();

/**
 * Ejecuta `fn` dentro de un contexto de correlación aislado.
 * Todas las operaciones asíncronas lanzadas dentro de `fn` heredarán este `correlationId`.
 *
 * @template T
 * @param {() => T} fn
 * @param {{
 *   correlationId?: string,
 *   operation?: string,
 *   metadata?: Record<string, unknown>,
 * }} [options={}]
 * @returns {T}
 */
export function runWithCorrelation(fn, options = {}) {
  const correlationId =
    typeof options.correlationId === 'string' && options.correlationId.trim().length > 0
      ? options.correlationId.trim()
      : `corr_${randomUUID()}`;

  /** @type {CorrelationStore} */
  const store = Object.freeze({
    correlationId,
    ...(options.operation ? { operation: options.operation } : {}),
    ...(options.metadata ? { metadata: Object.freeze({ ...options.metadata }) } : {}),
  });

  return storage.run(store, fn);
}

/**
 * Obtiene el almacén completo de correlación activo, o `undefined` si no existe.
 * @returns {CorrelationStore | undefined}
 */
export function getCorrelationContext() {
  return storage.getStore();
}

/**
 * Devuelve el `correlationId` del flujo asíncrono actual, o `'no-correlation'` fuera de contexto.
 * @returns {string}
 */
export function getCorrelationId() {
  return storage.getStore()?.correlationId ?? 'no-correlation';
}
