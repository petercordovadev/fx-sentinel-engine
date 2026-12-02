/**
 * @fileoverview Jerarquía de errores tipados de la capa de Dominio.
 *
 * NOTA PEDAGÓGICA DE ARQUITECTURA:
 * En sistemas financieros en producción, lanzar `new Error('algo falló')` es un
 * antipatrón crítico por tres motivos:
 * 1. Obliga a capas superiores (HTTP/CLI/Workers) a inspeccionar strings con
 *    `.includes()` para decidir si responder HTTP 400, 409 o 422.
 * 2. Impide distinguir entre *errores operacionales de dominio* (ej. slippage
 *    excesivo: la regla funcionó y protegió el dinero) y *bugs de programación*
 *    (ej. TypeError: null reference).
 * 3. Dificulta la auditoría y el enrutamiento hacia Dead Letter Queues (DLQ),
 *    donde se necesita un código estable (`code`) y contexto estructurado (`details`).
 */

/**
 * Error base para todas las violaciones de invariantes y reglas de negocio.
 */
export class DomainError extends Error {
  /**
   * @param {string} message - Descripción legible del incumplimiento de negocio.
   * @param {string} code - Código estable orientado a máquinas (ej. `DOMAIN_EXCESSIVE_SLIPPAGE`).
   * @param {Record<string, unknown>} [details={}] - Contexto estructurado serializable para auditoría/logs.
   */
  constructor(message, code, details = {}) {
    super(message);
    this.name = new.target.name;

    /** @readonly @type {string} */
    this.code = code;

    /** @readonly @type {Readonly<Record<string, unknown>>} */
    this.details = Object.freeze({ ...details });

    /** @readonly @type {string} */
    this.timestamp = new Date().toISOString();

    /**
     * Marca este fallo como una violación esperada de reglas de negocio, no un crash inesperado.
     * @readonly @type {boolean}
     */
    this.isOperational = true;

    const errorCtor = /** @type {ErrorConstructor & { captureStackTrace?: (target: object, ctor?: Function) => void }} */ (
      Error
    );
    if (typeof errorCtor.captureStackTrace === 'function') {
      errorCtor.captureStackTrace(this, new.target);
    }
  }

  /**
   * Serialización estructurada segura para logs JSON, respuestas API y persistencia en DLQ.
   * @returns {{ name: string, code: string, message: string, details: Readonly<Record<string, unknown>>, timestamp: string, isOperational: boolean }}
   */
  toJSON() {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      details: this.details,
      timestamp: this.timestamp,
      isOperational: this.isOperational,
    };
  }
}

/**
 * Se lanza cuando se intenta construir un Value Object `Money` con datos inválidos
 * (ej. NaN, Infinity, exceso de decimales o divisa mal formada).
 */
export class InvalidMoneyError extends DomainError {
  /**
   * @param {string} message
   * @param {Record<string, unknown>} [details={}]
   */
  constructor(message, details = {}) {
    super(message, 'DOMAIN_INVALID_MONEY', details);
  }
}

/**
 * Se lanza al intentar operar aritméticamente dos montos de divisas distintas
 * (ej. sumar USD con EUR sin conversión FX explícita).
 */
export class CurrencyMismatchError extends DomainError {
  /**
   * @param {string} expectedCurrency
   * @param {string} actualCurrency
   */
  constructor(expectedCurrency, actualCurrency) {
    super(
      `No se pueden operar divisas incompatibles: se esperaba ${expectedCurrency}, se recibió ${actualCurrency}.`,
      'DOMAIN_CURRENCY_MISMATCH',
      { expectedCurrency, actualCurrency },
    );
  }
}

/**
 * Se lanza cuando un par de divisas (`BASE/QUOTE`) es inválido o redundante (ej. `USD/USD`).
 */
export class InvalidCurrencyPairError extends DomainError {
  /**
   * @param {string} message
   * @param {Record<string, unknown>} [details={}]
   */
  constructor(message, details = {}) {
    super(message, 'DOMAIN_INVALID_CURRENCY_PAIR', details);
  }
}

/**
 * Se lanza cuando la clave de idempotencia no cumple los requisitos de formato o entropía.
 */
export class InvalidIdempotencyKeyError extends DomainError {
  /**
   * @param {string} message
   * @param {Record<string, unknown>} [details={}]
   */
  constructor(message, details = {}) {
    super(message, 'DOMAIN_INVALID_IDEMPOTENCY_KEY', details);
  }
}

/**
 * Se lanza cuando la desviación cambiaria (slippage) supera el umbral máximo permitido
 * por la política de protección contra volatilidad.
 */
export class ExcessiveSlippageError extends DomainError {
  /**
   * @param {{ slippageBps: number, maxAllowedBps: number, expectedRate: number, executedRate: number, pair?: string }} params
   */
  constructor({ slippageBps, maxAllowedBps, expectedRate, executedRate, pair }) {
    super(
      `Slippage adverso de ${slippageBps} bps excede el límite máximo permitido de ${maxAllowedBps} bps` +
        (pair ? ` para el par ${pair}` : '') +
        '.',
      'DOMAIN_EXCESSIVE_SLIPPAGE',
      { slippageBps, maxAllowedBps, expectedRate, executedRate, ...(pair ? { pair } : {}) },
    );
  }
}

/**
 * Se lanza cuando un LiquidityPool no posee fondos suficientes para reservar una liquidación.
 */
export class InsufficientLiquidityError extends DomainError {
  /**
   * @param {{ poolId: string, currency: string, requested: string, available: string }} params
   */
  constructor({ poolId, currency, requested, available }) {
    super(
      `Liquidez insuficiente en el pool '${poolId}' (${currency}): solicitado ${requested}, disponible ${available}.`,
      'DOMAIN_INSUFFICIENT_LIQUIDITY',
      { poolId, currency, requested, available },
    );
  }
}

/**
 * Se lanza al intentar una transición de estado ilegal en la máquina de estados de `Transaction`.
 */
export class InvalidTransactionStateError extends DomainError {
  /**
   * @param {{ transactionId: string, currentStatus: string, attemptedAction: string, allowedFrom?: readonly string[] }} params
   */
  constructor({ transactionId, currentStatus, attemptedAction, allowedFrom }) {
    super(
      `Transición ilegal en transacción '${transactionId}': no se puede ejecutar '${attemptedAction}' desde el estado '${currentStatus}'.`,
      'DOMAIN_INVALID_TRANSACTION_STATE',
      {
        transactionId,
        currentStatus,
        attemptedAction,
        ...(allowedFrom ? { allowedFrom } : {}),
      },
    );
  }
}

/**
 * Se lanza cuando una evaluación de riesgo (LLM o heurística) viola sus invariantes de dominio.
 */
export class InvalidRiskAssessmentError extends DomainError {
  /**
   * @param {string} message
   * @param {Record<string, unknown>} [details={}]
   */
  constructor(message, details = {}) {
    super(message, 'DOMAIN_INVALID_RISK_ASSESSMENT', details);
  }
}
