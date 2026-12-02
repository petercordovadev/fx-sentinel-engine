/**
 * @fileoverview Semáforo y **Worker Pool** de concurrencia acotada con contrapresión (*backpressure*).
 *
 * NOTA PEDAGÓGICA DE ARQUITECTURA:
 * En Node.js, hacer `await Promise.all(items.map(callExternalApi))` sobre un lote de
 * 2,000 webhooks es una receta segura para un incidente en producción:
 * - Abre 2,000 sockets TCP simultáneos (agotando descriptores de archivo `EMFILE`).
 * - Dispara errores HTTP `429 Too Many Requests` en Gemini/Claude y proveedores FX.
 * - Acumula buffers JSON en heap hasta provocar `OOMKilled` en Kubernetes/Docker.
 *
 * `WorkerPool` resuelve esto mediante un **semáforo asíncrono FIFO**:
 * - Como máximo `maxConcurrency` tareas ejecutan en paralelo en cualquier instante.
 * - Las tareas adicionales esperan en cola hasta un límite `maxQueueSize` (*backpressure*).
 * - Expone `drain()` para esperar ordenadamente a que todas las tareas en vuelo terminen
 *   durante un **Graceful Shutdown** (`SIGINT` / `SIGTERM`).
 */

import { QueueOverflowError } from './ResilienceErrors.js';

/**
 * @typedef {{
 *   run: () => Promise<void>,
 * }} QueuedJob
 */

/**
 * Controlador de concurrencia acotada para lotes y llamadas a APIs con Rate Limits.
 */
export class WorkerPool {
  /** @readonly @type {number} */
  maxConcurrency;

  /** @readonly @type {number} */
  maxQueueSize;

  /** @type {number} */
  #activeCount = 0;

  /** @type {number} */
  #peakActiveCount = 0;

  /** @type {number} */
  #completedCount = 0;

  /** @type {number} */
  #failedCount = 0;

  /** @type {QueuedJob[]} */
  #queue = [];

  /** @type {Array<() => void>} */
  #drainResolvers = [];

  /**
   * @param {{
   *   maxConcurrency?: number,
   *   maxQueueSize?: number,
   * }} [options={}]
   */
  constructor({ maxConcurrency = 5, maxQueueSize = 1_000 } = {}) {
    if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) {
      throw new RangeError('`maxConcurrency` debe ser un entero >= 1.');
    }
    if (!Number.isInteger(maxQueueSize) || maxQueueSize < 0) {
      throw new RangeError('`maxQueueSize` debe ser un entero >= 0.');
    }

    this.maxConcurrency = maxConcurrency;
    this.maxQueueSize = maxQueueSize;
  }

  /**
   * Métricas en vivo del pool para observabilidad y pruebas de concurrencia.
   */
  getMetrics() {
    return Object.freeze({
      maxConcurrency: this.maxConcurrency,
      maxQueueSize: this.maxQueueSize,
      activeCount: this.#activeCount,
      queuedCount: this.#queue.length,
      peakActiveCount: this.#peakActiveCount,
      completedCount: this.#completedCount,
      failedCount: this.#failedCount,
    });
  }

  /**
   * Encola y ejecuta una tarea asíncrona respetando `maxConcurrency`.
   *
   * @template T
   * @param {() => Promise<T>} task
   * @returns {Promise<T>}
   */
  execute(task) {
    if (this.#activeCount >= this.maxConcurrency && this.#queue.length >= this.maxQueueSize) {
      return Promise.reject(
        new QueueOverflowError({
          maxQueueSize: this.maxQueueSize,
          activeCount: this.#activeCount,
        }),
      );
    }

    return new Promise((resolve, reject) => {
      /** @type {QueuedJob} */
      const job = {
        run: async () => {
          this.#activeCount += 1;
          if (this.#activeCount > this.#peakActiveCount) {
            this.#peakActiveCount = this.#activeCount;
          }

          try {
            const value = await task();
            this.#completedCount += 1;
            resolve(value);
          } catch (error) {
            this.#failedCount += 1;
            reject(error);
          } finally {
            this.#activeCount -= 1;
            this.#pumpNext();
          }
        },
      };

      if (this.#activeCount < this.maxConcurrency) {
        void job.run();
      } else {
        this.#queue.push(job);
      }
    });
  }

  /**
   * Procesa un lote de elementos con concurrencia limitada preservando el orden de salida.
   * Devuelve resultados estilo `Promise.allSettled` para que un ítem fallido no aborte todo el lote.
   *
   * @template T
   * @template R
   * @param {readonly T[]} items
   * @param {(item: T, index: number) => Promise<R>} workerFn
   * @returns {Promise<Array<PromiseSettledResult<R>>>}
   */
  async mapSettled(items, workerFn) {
    const promises = items.map((item, index) => this.execute(() => workerFn(item, index)));
    return Promise.allSettled(promises);
  }

  /**
   * Espera a que no queden tareas activas ni encoladas (clave para Graceful Shutdown).
   * @returns {Promise<void>}
   */
  drain() {
    if (this.#activeCount === 0 && this.#queue.length === 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.#drainResolvers.push(resolve);
    });
  }

  #pumpNext() {
    while (this.#activeCount < this.maxConcurrency && this.#queue.length > 0) {
      const nextJob = this.#queue.shift();
      if (nextJob) {
        void nextJob.run();
      }
    }

    if (this.#activeCount === 0 && this.#queue.length === 0 && this.#drainResolvers.length > 0) {
      const resolvers = this.#drainResolvers.splice(0);
      for (const resolve of resolvers) {
        resolve();
      }
    }
  }
}
