/**
 * @fileoverview Implementación desde cero del patrón **Circuit Breaker** (3 estados).
 *
 * NOTA PEDAGÓGICA DE ARQUITECTURA:
 * Cuando un servicio externo (API de IA o feed FX) se degrada y responde con
 * timeouts de 10s, seguir enviándole tráfico satura conexiones, acumula promesas
 * en memoria y provoca **fallos en cascada** (*cascading failures*) que derriban
 * todo el microservicio.
 *
 * El Circuit Breaker funciona como un disyuntor eléctrico con 3 estados:
 * 1. `CLOSED` (Normal): deja pasar tráfico y cuenta fallos consecutivos de infraestructura.
 *    Nota crítica: errores de dominio (`DomainError`) NO disparan el disyuntor porque
 *    el servicio externo funcionó correctamente.
 * 2. `OPEN` (Cortocircuito): al alcanzar `failureThreshold`, falla instantáneamente
 *    (`CircuitBreakerOpenError`, *fail-fast*) sin tocar la red durante `resetTimeoutMs`,
 *    permitiendo al servicio remoto recuperarse o activar un *fallback* local.
 * 3. `HALF_OPEN` (Sondeo): tras vencer `resetTimeoutMs`, deja pasar hasta
 *    `halfOpenMaxAttempts` peticiones de prueba. Si tienen éxito -> `CLOSED`;
 *    si alguna falla -> vuelve inmediatamente a `OPEN`.
 */

import { DomainError } from '../../domain/index.js';
import { CircuitBreakerOpenError } from './ResilienceErrors.js';

/**
 * Estados de la máquina del Circuit Breaker.
 * @readonly
 * @enum {string}
 */
export const CIRCUIT_STATES = Object.freeze({
  CLOSED: 'CLOSED',
  OPEN: 'OPEN',
  HALF_OPEN: 'HALF_OPEN',
});

/** @typedef {'CLOSED' | 'OPEN' | 'HALF_OPEN'} CircuitState */

/**
 * @typedef {{
 *   name: string,
 *   failureThreshold?: number,
 *   resetTimeoutMs?: number,
 *   halfOpenMaxAttempts?: number,
 *   isFailure?: (error: unknown) => boolean,
 *   nowFn?: () => number,
 *   onStateChange?: (event: { name: string, from: CircuitState, to: CircuitState, consecutiveFailures: number }) => void,
 * }} CircuitBreakerOptions
 */

/**
 * Disyuntor de tolerancia a fallos para proteger integraciones externas.
 */
export class CircuitBreaker {
  /** @readonly @type {string} */
  name;

  /** @readonly @type {number} */
  failureThreshold;

  /** @readonly @type {number} */
  resetTimeoutMs;

  /** @readonly @type {number} */
  halfOpenMaxAttempts;

  /** @type {CircuitState} */
  #state = 'CLOSED';

  /** @type {number} */
  #consecutiveFailures = 0;

  /** @type {number} */
  #openedAtMs = 0;

  /** @type {number} */
  #halfOpenInFlight = 0;

  /** @type {number} */
  #halfOpenSuccesses = 0;

  /** @type {number} */
  #halfOpenEpoch = 0;

  /** @type {(error: unknown) => boolean} */
  #isFailure;

  /** @type {() => number} */
  #nowFn;

  /** @type {CircuitBreakerOptions['onStateChange']} */
  #onStateChange;

  /**
   * @param {CircuitBreakerOptions} options
   */
  constructor({
    name,
    failureThreshold = 5,
    resetTimeoutMs = 15_000,
    halfOpenMaxAttempts = 1,
    isFailure = (err) => !(err instanceof DomainError),
    nowFn = () => Date.now(),
    onStateChange,
  }) {
    if (!name || typeof name !== 'string') {
      throw new TypeError('CircuitBreaker requiere un `name` descriptivo.');
    }
    if (!Number.isInteger(failureThreshold) || failureThreshold < 1) {
      throw new RangeError('`failureThreshold` debe ser un entero >= 1.');
    }
    if (!Number.isFinite(resetTimeoutMs) || resetTimeoutMs <= 0) {
      throw new RangeError('`resetTimeoutMs` debe ser > 0.');
    }
    if (!Number.isInteger(halfOpenMaxAttempts) || halfOpenMaxAttempts < 1) {
      throw new RangeError('`halfOpenMaxAttempts` debe ser un entero >= 1.');
    }

    this.name = name;
    this.failureThreshold = failureThreshold;
    this.resetTimeoutMs = resetTimeoutMs;
    this.halfOpenMaxAttempts = halfOpenMaxAttempts;
    this.#isFailure = isFailure;
    this.#nowFn = nowFn;
    this.#onStateChange = onStateChange;
  }

  /** @returns {CircuitState} */
  get state() {
    return this.#peekState();
  }

  /** @returns {number} */
  get consecutiveFailures() {
    return this.#consecutiveFailures;
  }

  /**
   * Instantánea estrictamente de solo lectura para healthchecks (`/health`) y métricas.
   * No muta `#state`, no reinicia contadores ni dispara `onStateChange`.
   */
  getMetrics() {
    const currentState = this.#peekState();
    return Object.freeze({
      name: this.name,
      state: currentState,
      consecutiveFailures: this.#consecutiveFailures,
      failureThreshold: this.failureThreshold,
      resetTimeoutMs: this.resetTimeoutMs,
      nextAttemptAt:
        currentState === 'OPEN'
          ? new Date(this.#openedAtMs + this.resetTimeoutMs).toISOString()
          : null,
    });
  }

  /**
   * Ejecuta `operation` bajo la protección del Circuit Breaker.
   *
   * @template T
   * @param {() => Promise<T>} operation
   * @returns {Promise<T>}
   */
  async execute(operation) {
    this.#refreshOpenTimeout();

    if (this.#state === 'OPEN') {
      throw new CircuitBreakerOpenError({
        name: this.name,
        state: this.#state,
        nextAttemptAt: new Date(this.#openedAtMs + this.resetTimeoutMs).toISOString(),
      });
    }

    const isHalfOpenProbe = this.#state === 'HALF_OPEN';
    /** @type {number | null} */
    let probeEpoch = null;

    if (isHalfOpenProbe) {
      if (this.#halfOpenInFlight >= this.halfOpenMaxAttempts) {
        throw new CircuitBreakerOpenError({
          name: this.name,
          state: this.#state,
          nextAttemptAt: new Date(this.#nowFn() + 250).toISOString(),
        });
      }
      this.#halfOpenInFlight += 1;
      probeEpoch = this.#halfOpenEpoch;
    }

    try {
      const result = await operation();
      this.#recordSuccess(probeEpoch);
      return result;
    } catch (error) {
      if (this.#isFailure(error)) {
        this.#recordFailure(probeEpoch);
      } else if (probeEpoch !== null) {
        // Un error de dominio demuestra que el servicio remoto sí respondió sano
        this.#recordSuccess(probeEpoch);
      }
      throw error;
    } finally {
      if (probeEpoch !== null && this.#halfOpenEpoch === probeEpoch) {
        this.#halfOpenInFlight = Math.max(0, this.#halfOpenInFlight - 1);
      }
    }
  }

  /**
   * Reinicia manualmente el disyuntor a `CLOSED` (útil en operaciones CLI o pruebas).
   */
  reset() {
    this.#consecutiveFailures = 0;
    this.#halfOpenInFlight = 0;
    this.#halfOpenSuccesses = 0;
    this.#halfOpenEpoch += 1;
    this.#openedAtMs = 0;
    this.#transitionTo('CLOSED');
  }

  /**
   * Consulta el estado efectivo sin provocar transiciones ni efectos secundarios.
   * @returns {CircuitState}
   */
  #peekState() {
    if (this.#state === 'OPEN' && this.#nowFn() - this.#openedAtMs >= this.resetTimeoutMs) {
      return 'HALF_OPEN';
    }
    return this.#state;
  }

  #refreshOpenTimeout() {
    if (this.#state === 'OPEN' && this.#nowFn() - this.#openedAtMs >= this.resetTimeoutMs) {
      this.#halfOpenSuccesses = 0;
      this.#halfOpenInFlight = 0;
      this.#halfOpenEpoch += 1;
      this.#transitionTo('HALF_OPEN');
    }
  }

  /**
   * @param {number | null} probeEpoch
   */
  #recordSuccess(probeEpoch) {
    if (probeEpoch !== null) {
      if (this.#state !== 'HALF_OPEN' || this.#halfOpenEpoch !== probeEpoch) {
        return;
      }
      this.#halfOpenSuccesses += 1;
      if (this.#halfOpenSuccesses >= this.halfOpenMaxAttempts) {
        this.#consecutiveFailures = 0;
        this.#halfOpenSuccesses = 0;
        this.#halfOpenInFlight = 0;
        this.#halfOpenEpoch += 1;
        this.#transitionTo('CLOSED');
      }
      return;
    }

    if (this.#state === 'CLOSED') {
      this.#consecutiveFailures = 0;
    }
  }

  /**
   * @param {number | null} probeEpoch
   */
  #recordFailure(probeEpoch) {
    if (probeEpoch !== null) {
      if (this.#state !== 'HALF_OPEN' || this.#halfOpenEpoch !== probeEpoch) {
        return;
      }
      this.#consecutiveFailures += 1;
      this.#openedAtMs = this.#nowFn();
      this.#halfOpenSuccesses = 0;
      this.#halfOpenInFlight = 0;
      this.#halfOpenEpoch += 1;
      this.#transitionTo('OPEN');
      return;
    }

    this.#consecutiveFailures += 1;

    if (this.#consecutiveFailures >= this.failureThreshold) {
      this.#openedAtMs = this.#nowFn();
      this.#halfOpenSuccesses = 0;
      this.#halfOpenInFlight = 0;
      this.#halfOpenEpoch += 1;
      this.#transitionTo('OPEN');
    }
  }

  /**
   * @param {CircuitState} nextState
   */
  #transitionTo(nextState) {
    if (this.#state === nextState) return;
    const prev = this.#state;
    this.#state = nextState;
    this.#onStateChange?.({
      name: this.name,
      from: prev,
      to: nextState,
      consecutiveFailures: this.#consecutiveFailures,
    });
  }
}
