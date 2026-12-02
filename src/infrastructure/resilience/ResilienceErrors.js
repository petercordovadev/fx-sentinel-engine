/**
 * @fileoverview Errores tipados para patrones de resiliencia e infraestructura.
 *
 * NOTA PEDAGÓGICA DE ARQUITECTURA:
 * Distinguir entre errores **reintentables** (`isRetryable: true`, ej. timeout de red,
 * HTTP 429/503) y **no reintentables** (`isRetryable: false`, ej. Circuit Breaker abierto,
 * desbordamiento de cola, o errores de validación/dominio) evita amplificar incidentes
 * mediante reintentos inútiles (*retry storms*).
 */

/**
 * Error base de infraestructura/resiliencia con bandera explícita de reintento.
 */
export class ResilienceError extends Error {
  /** @readonly @type {string} */
  code;

  /** @readonly @type {boolean} */
  isRetryable;

  /** @readonly @type {Readonly<Record<string, unknown>>} */
  details;

  /**
   * @param {string} message
   * @param {string} code
   * @param {{ isRetryable?: boolean, details?: Record<string, unknown>, cause?: unknown }} [options={}]
   */
  constructor(message, code, { isRetryable = false, details = {}, cause } = {}) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = new.target.name;
    this.code = code;
    this.isRetryable = isRetryable;
    this.details = Object.freeze({ ...details });
  }
}

/**
 * Se lanza en modo *fail-fast* cuando el Circuit Breaker está en estado `OPEN`
 * o ha alcanzado el máximo de sondas simultáneas en `HALF_OPEN`.
 */
export class CircuitBreakerOpenError extends ResilienceError {
  /**
   * @param {{ name: string, state: string, nextAttemptAt: string }} params
   */
  constructor({ name, state, nextAttemptAt }) {
    super(
      `CircuitBreaker '${name}' está en estado ${state}. Próximo intento habilitado en ${nextAttemptAt}.`,
      'INFRA_CIRCUIT_BREAKER_OPEN',
      {
        isRetryable: false,
        details: { name, state, nextAttemptAt },
      },
    );
  }
}

/**
 * Se lanza cuando la cola de espera del `WorkerPool` alcanza su límite de contrapresión
 * (*backpressure*), protegiendo la memoria del proceso ante picos de tráfico.
 */
export class QueueOverflowError extends ResilienceError {
  /**
   * @param {{ maxQueueSize: number, activeCount: number }} params
   */
  constructor({ maxQueueSize, activeCount }) {
    super(
      `WorkerPool saturado: cola llena (${maxQueueSize} tareas en espera, ${activeCount} activas).`,
      'INFRA_QUEUE_OVERFLOW',
      {
        isRetryable: true,
        details: { maxQueueSize, activeCount },
      },
    );
  }
}

/**
 * Error transitorio de red o dependencia externa elegible para Exponential Backoff.
 */
export class TransientInfrastructureError extends ResilienceError {
  /**
   * @param {string} message
   * @param {{ details?: Record<string, unknown>, cause?: unknown }} [options={}]
   */
  constructor(message, options = {}) {
    super(message, 'INFRA_TRANSIENT_FAILURE', {
      isRetryable: true,
      details: options.details,
      cause: options.cause,
    });
  }
}
