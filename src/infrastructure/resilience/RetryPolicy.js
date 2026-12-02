/**
 * @fileoverview Política de reintentos con **Exponential Backoff + Full Jitter**.
 *
 * NOTA PEDAGÓGICA DE ARQUITECTURA:
 * ¿Por qué el Exponential Backoff simple (`1s, 2s, 4s`) NO basta en producción?
 * Cuando una API externa (ej. Gemini o un proveedor FX) sufre un micro-corte de 3s,
 * 500 peticiones fallan casi al mismo milisegundo. Sin aleatoriedad, las 500
 * reintentan sincronizadas exactamente a `t+1s`, `t+2s`, `t+4s`, generando picos
 * que tumban el servicio justo cuando intenta recuperarse (**Efecto Thundering Herd**).
 *
 * **Full Jitter** (recomendado por la arquitectura de AWS) elige un retraso uniforme
 * en `[0, min(maxDelayMs, baseDelayMs * 2^attempt)]`, dispersando la carga en el tiempo
 * y reduciendo drásticamente el tiempo medio de recuperación.
 */

import { DomainError } from '../../domain/index.js';
import { CircuitBreakerOpenError, ResilienceError } from './ResilienceErrors.js';

/**
 * @typedef {'full' | 'equal'} JitterStrategy
 */

/**
 * @typedef {{
 *   maxAttempts?: number,
 *   baseDelayMs?: number,
 *   maxDelayMs?: number,
 *   jitter?: JitterStrategy,
 *   shouldRetry?: (error: unknown, attempt: number) => boolean,
 *   onRetry?: (info: { attempt: number, maxAttempts: number, delayMs: number, error: unknown }) => void,
 *   sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>,
 *   randomFn?: () => number,
 * }} RetryPolicyOptions
 */

/**
 * Espera cancelable mediante `AbortSignal` para soportar Graceful Shutdown sin colgar timers.
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
function defaultSleep(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new Error('Operación abortada durante backoff.'));
  }

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);

    // No bloquea la salida del proceso si ya no hay otro trabajo pendiente
    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('Operación abortada durante backoff.'));
    };

    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Regla por defecto: nunca reintentar errores de negocio (`DomainError`) ni
 * cuando el Circuit Breaker ya está abierto o un error declara `isRetryable === false`.
 *
 * @param {unknown} error
 * @returns {boolean}
 */
export function defaultShouldRetry(error) {
  if (error instanceof DomainError) return false;
  if (error instanceof CircuitBreakerOpenError) return false;
  if (error instanceof ResilienceError) return error.isRetryable;
  if (error instanceof Error && error.name === 'AbortError') return false;
  return true;
}

/**
 * Ejecutor de reintentos con Exponential Backoff y Jitter configurable.
 */
export class RetryPolicy {
  /** @readonly @type {number} */
  maxAttempts;

  /** @readonly @type {number} */
  baseDelayMs;

  /** @readonly @type {number} */
  maxDelayMs;

  /** @readonly @type {JitterStrategy} */
  jitter;

  /** @type {(error: unknown, attempt: number) => boolean} */
  #shouldRetry;

  /** @type {((info: { attempt: number, maxAttempts: number, delayMs: number, error: unknown }) => void) | undefined} */
  #onRetry;

  /** @type {(ms: number, signal?: AbortSignal) => Promise<void>} */
  #sleepFn;

  /** @type {() => number} */
  #randomFn;

  /**
   * @param {RetryPolicyOptions} [options={}]
   */
  constructor({
    maxAttempts = 3,
    baseDelayMs = 150,
    maxDelayMs = 5_000,
    jitter = 'full',
    shouldRetry = defaultShouldRetry,
    onRetry,
    sleepFn = defaultSleep,
    randomFn = Math.random,
  } = {}) {
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
      throw new RangeError('`maxAttempts` debe ser un entero >= 1.');
    }
    if (!Number.isFinite(baseDelayMs) || baseDelayMs < 0) {
      throw new RangeError('`baseDelayMs` debe ser un número finito >= 0.');
    }
    if (!Number.isFinite(maxDelayMs) || maxDelayMs < baseDelayMs) {
      throw new RangeError('`maxDelayMs` debe ser >= `baseDelayMs`.');
    }

    this.maxAttempts = maxAttempts;
    this.baseDelayMs = baseDelayMs;
    this.maxDelayMs = maxDelayMs;
    this.jitter = jitter;
    this.#shouldRetry = shouldRetry;
    this.#onRetry = onRetry;
    this.#sleepFn = sleepFn;
    this.#randomFn = randomFn;
  }

  /**
   * Calcula el retraso en milisegundos para un intento fallido (1-indexed).
   * @param {number} attempt - Número del intento que acaba de fallar (1, 2, ...).
   * @returns {number}
   */
  computeDelayMs(attempt) {
    const exponentialCap = Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** (attempt - 1));
    const rand = Math.min(1, Math.max(0, this.#randomFn()));

    if (this.jitter === 'equal') {
      const half = exponentialCap / 2;
      return Math.round(half + rand * half);
    }

    // Full Jitter: distribución uniforme en [0, exponentialCap]
    return Math.round(rand * exponentialCap);
  }

  /**
   * Ejecuta `operation` reintentando ante fallos elegibles hasta `maxAttempts`.
   *
   * @template T
   * @param {(attempt: number) => Promise<T>} operation
   * @param {{ signal?: AbortSignal }} [execOptions={}]
   * @returns {Promise<T>}
   */
  async execute(operation, { signal } = {}) {
    /** @type {unknown} */
    let lastError;

    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      if (signal?.aborted) {
        throw signal.reason ?? new Error('Operación abortada antes del intento.');
      }

      try {
        return await operation(attempt);
      } catch (error) {
        lastError = error;

        const isLastAttempt = attempt >= this.maxAttempts;
        if (isLastAttempt || !this.#shouldRetry(error, attempt)) {
          throw error;
        }

        const delayMs = this.computeDelayMs(attempt);
        this.#onRetry?.({
          attempt,
          maxAttempts: this.maxAttempts,
          delayMs,
          error,
        });

        await this.#sleepFn(delayMs, signal);
      }
    }

    throw lastError;
  }
}
