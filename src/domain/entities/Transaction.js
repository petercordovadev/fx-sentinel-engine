/**
 * @fileoverview Aggregate Root `Transaction` con Máquina de Estados Finitos (FSM)
 * y registro de auditoría inmutable.
 *
 * NOTA PEDAGÓGICA DE ARQUITECTURA:
 * En software financiero, las entidades NO deben ser simples bolsas de datos mutables
 * (`tx.status = 'SETTLED'`). Permitir mutaciones arbitrarias rompe invariantes críticos:
 * - Liquidar una transacción que nunca pasó por evaluación de riesgo.
 * - Rechazar o volver a liquidar una operación ya cerrada (`SETTLED`), rompiendo el ledger.
 *
 * `Transaction` aplica **Cumplimiento por Construcción**:
 * 1. Usa campos privados nativos (`#status`, `#history`, etc.) para que ninguna capa
 *    externa pueda alterar el estado sin pasar por las reglas de negocio.
 * 2. Modela explícitamente una **FSM** (`PENDING -> RISK_EVALUATED -> SETTLED | REJECTED | FAILED_DLQ`).
 * 3. Cada transición añade un evento inmutable al historial (`history`), sirviendo
 *    como rastro contable (*audit trail*) listo para persistencia inmutable.
 */

import { randomUUID } from 'node:crypto';
import {
  CurrencyMismatchError,
  InvalidMoneyError,
  InvalidRiskAssessmentError,
  InvalidTransactionStateError,
} from '../errors/DomainError.js';
import { CurrencyPair } from '../value-objects/CurrencyPair.js';
import { IdempotencyKey } from '../value-objects/IdempotencyKey.js';
import { Money } from '../value-objects/Money.js';
import { RiskAssessment } from './RiskAssessment.js';

/**
 * Estados legales del ciclo de vida de una liquidación FX.
 * @readonly
 * @enum {string}
 */
export const TRANSACTION_STATUS = Object.freeze({
  PENDING: 'PENDING',
  RISK_EVALUATED: 'RISK_EVALUATED',
  SETTLED: 'SETTLED',
  REJECTED: 'REJECTED',
  FAILED_DLQ: 'FAILED_DLQ',
});

/** @typedef {'PENDING' | 'RISK_EVALUATED' | 'SETTLED' | 'REJECTED' | 'FAILED_DLQ'} TransactionStatus */

/**
 * @typedef {Readonly<{
 *   from: TransactionStatus | null,
 *   to: TransactionStatus,
 *   reason: string,
 *   at: string,
 * }>} TransactionAuditEntry
 */

/** @type {ReadonlySet<TransactionStatus>} */
const TERMINAL_STATUSES = Object.freeze(
  new Set(/** @type {TransactionStatus[]} */ (['SETTLED', 'REJECTED', 'FAILED_DLQ'])),
);

/**
 * Aggregate Root que representa una operación de liquidación cambiaria y su ciclo de vida.
 */
export class Transaction {
  /** @readonly @type {string} */
  id;

  /** @readonly @type {IdempotencyKey} */
  idempotencyKey;

  /** @readonly @type {CurrencyPair} */
  pair;

  /** @readonly @type {Money} */
  sourceAmount;

  /** @readonly @type {number} */
  expectedRate;

  /** @readonly @type {Readonly<Record<string, unknown>>} */
  metadata;

  /** @readonly @type {string} */
  createdAt;

  /** @type {TransactionStatus} */
  #status;

  /** @type {number | null} */
  #executedRate;

  /** @type {Money | null} */
  #settledAmount;

  /** @type {Money | null} */
  #hedgeBuffer;

  /** @type {number | null} */
  #slippageBps;

  /** @type {RiskAssessment | null} */
  #riskAssessment;

  /** @type {string | null} */
  #failureReason;

  /** @type {string} */
  #updatedAt;

  /** @type {TransactionAuditEntry[]} */
  #history;

  /**
   * @param {{
   *   id?: string,
   *   idempotencyKey: IdempotencyKey,
   *   pair: CurrencyPair,
   *   sourceAmount: Money,
   *   expectedRate: number,
   *   metadata?: Record<string, unknown>,
   *   createdAt?: string,
   * }} params
   */
  constructor({
    id,
    idempotencyKey,
    pair,
    sourceAmount,
    expectedRate,
    metadata = {},
    createdAt,
  }) {
    if (!(idempotencyKey instanceof IdempotencyKey)) {
      throw new InvalidMoneyError('`idempotencyKey` debe ser una instancia de IdempotencyKey.');
    }
    if (!(pair instanceof CurrencyPair)) {
      throw new InvalidMoneyError('`pair` debe ser una instancia de CurrencyPair.');
    }
    if (!(sourceAmount instanceof Money) || !sourceAmount.isPositive()) {
      throw new InvalidMoneyError('`sourceAmount` debe ser un Money estrictamente positivo.');
    }
    if (sourceAmount.currency !== pair.base) {
      throw new CurrencyMismatchError(pair.base, sourceAmount.currency);
    }
    if (typeof expectedRate !== 'number' || !Number.isFinite(expectedRate) || expectedRate <= 0) {
      throw new InvalidMoneyError('`expectedRate` debe ser un número finito mayor a 0.', {
        expectedRate,
      });
    }

    const now = createdAt ?? new Date().toISOString();

    this.id = id ?? `tx_${randomUUID()}`;
    this.idempotencyKey = idempotencyKey;
    this.pair = pair;
    this.sourceAmount = sourceAmount;
    this.expectedRate = expectedRate;
    this.metadata = Object.freeze({ ...metadata });
    this.createdAt = now;

    this.#status = 'PENDING';
    this.#executedRate = null;
    this.#settledAmount = null;
    this.#hedgeBuffer = null;
    this.#slippageBps = null;
    this.#riskAssessment = null;
    this.#failureReason = null;
    this.#updatedAt = now;
    this.#history = [
      Object.freeze({
        from: null,
        to: 'PENDING',
        reason: 'Transacción creada tras ingesta inicial.',
        at: now,
      }),
    ];
  }

  /** @returns {TransactionStatus} */
  get status() {
    return this.#status;
  }

  /** @returns {number | null} */
  get executedRate() {
    return this.#executedRate;
  }

  /** @returns {Money | null} */
  get settledAmount() {
    return this.#settledAmount;
  }

  /** @returns {Money | null} */
  get hedgeBuffer() {
    return this.#hedgeBuffer;
  }

  /** @returns {number | null} */
  get slippageBps() {
    return this.#slippageBps;
  }

  /** @returns {RiskAssessment | null} */
  get riskAssessment() {
    return this.#riskAssessment;
  }

  /** @returns {string | null} */
  get failureReason() {
    return this.#failureReason;
  }

  /** @returns {string} */
  get updatedAt() {
    return this.#updatedAt;
  }

  /**
   * Historial de transiciones inmutable (copia congelada para impedir mutación externa).
   * @returns {readonly TransactionAuditEntry[]}
   */
  get history() {
    return Object.freeze([...this.#history]);
  }

  /**
   * Indica si la transacción ya alcanzó un estado final del cual no puede salir.
   * @returns {boolean}
   */
  isTerminal() {
    return TERMINAL_STATUSES.has(this.#status);
  }

  /**
   * Registra la evaluación de riesgo (LLM o heurística).
   * - Solo permitida desde `PENDING`.
   * - Si el riesgo es `CRITICAL` (`isBlocked()`), transiciona automáticamente a `REJECTED`.
   *
   * @param {RiskAssessment} assessment
   * @returns {void}
   */
  applyRiskAssessment(assessment) {
    if (!(assessment instanceof RiskAssessment)) {
      throw new InvalidRiskAssessmentError('Debe proporcionar una instancia válida de RiskAssessment.');
    }

    this.#assertStatusIn(['PENDING'], 'applyRiskAssessment');
    this.#riskAssessment = assessment;

    if (assessment.isBlocked()) {
      const reason = `Bloqueada por riesgo ${assessment.level} (score=${assessment.score}): ${assessment.reasons.join('; ')}`;
      this.#failureReason = reason;
      this.#transitionTo('REJECTED', reason);
      return;
    }

    this.#transitionTo(
      'RISK_EVALUATED',
      `Evaluación de riesgo completada (${assessment.level}, score=${assessment.score}, provider=${assessment.provider}).`,
    );
  }

  /**
   * Liquida definitivamente la transacción tras superar validación de riesgo y slippage.
   * Solo permitida desde `RISK_EVALUATED` (impide liquidar sin análisis de riesgo previo).
   *
   * @param {{
   *   executedRate: number,
   *   settledAmount: Money,
   *   slippageBps: number,
   *   hedgeBuffer?: Money,
   * }} params
   * @returns {void}
   */
  settle({ executedRate, settledAmount, slippageBps, hedgeBuffer }) {
    this.#assertStatusIn(['RISK_EVALUATED'], 'settle');

    if (typeof executedRate !== 'number' || !Number.isFinite(executedRate) || executedRate <= 0) {
      throw new InvalidMoneyError('`executedRate` debe ser un número finito mayor a 0.', {
        executedRate,
      });
    }
    if (!(settledAmount instanceof Money) || !settledAmount.isPositive()) {
      throw new InvalidMoneyError('`settledAmount` debe ser un Money estrictamente positivo.');
    }
    if (settledAmount.currency !== this.pair.quote) {
      throw new CurrencyMismatchError(this.pair.quote, settledAmount.currency);
    }
    if (typeof slippageBps !== 'number' || !Number.isFinite(slippageBps)) {
      throw new InvalidMoneyError('`slippageBps` debe ser un número finito.', { slippageBps });
    }

    const resolvedHedge = hedgeBuffer ?? Money.zero(this.pair.quote);
    if (!(resolvedHedge instanceof Money) || resolvedHedge.isNegative()) {
      throw new InvalidMoneyError('`hedgeBuffer` debe ser un Money mayor o igual a cero.');
    }
    if (resolvedHedge.currency !== this.pair.quote) {
      throw new CurrencyMismatchError(this.pair.quote, resolvedHedge.currency);
    }

    this.#executedRate = executedRate;
    this.#settledAmount = settledAmount;
    this.#slippageBps = slippageBps;
    this.#hedgeBuffer = resolvedHedge;

    const hedgeNote = resolvedHedge.isPositive() ? `, hedge=${resolvedHedge.toString()}` : '';
    this.#transitionTo(
      'SETTLED',
      `Liquidada a tasa ${executedRate} (${settledAmount.toString()}, slippage=${slippageBps} bps${hedgeNote}).`,
    );
  }

  /**
   * Rechaza la transacción por una violación de regla de negocio (ej. slippage excesivo,
   * liquidez insuficiente o compliance). Permitida desde `PENDING` o `RISK_EVALUATED`.
   *
   * @param {string} reason
   * @returns {void}
   */
  reject(reason) {
    this.#assertStatusIn(['PENDING', 'RISK_EVALUATED'], 'reject');
    const cleanReason = typeof reason === 'string' && reason.trim() ? reason.trim() : 'Rechazada por regla de dominio.';
    this.#failureReason = cleanReason;
    this.#transitionTo('REJECTED', cleanReason);
  }

  /**
   * Marca la transacción como fallo técnico irrecuperable para enrutamiento a la DLQ
   * tras agotar los reintentos de infraestructura.
   *
   * @param {string} reason
   * @returns {void}
   */
  markFailedForDlq(reason) {
    this.#assertStatusIn(['PENDING', 'RISK_EVALUATED'], 'markFailedForDlq');
    const cleanReason =
      typeof reason === 'string' && reason.trim()
        ? reason.trim()
        : 'Fallo técnico tras agotar reintentos.';
    this.#failureReason = cleanReason;
    this.#transitionTo('FAILED_DLQ', cleanReason);
  }

  /**
   * @param {readonly TransactionStatus[]} allowedStatuses
   * @param {string} actionName
   */
  #assertStatusIn(allowedStatuses, actionName) {
    if (!allowedStatuses.includes(this.#status)) {
      throw new InvalidTransactionStateError({
        transactionId: this.id,
        currentStatus: this.#status,
        attemptedAction: actionName,
        allowedFrom: allowedStatuses,
      });
    }
  }

  /**
   * @param {TransactionStatus} nextStatus
   * @param {string} reason
   */
  #transitionTo(nextStatus, reason) {
    const now = new Date().toISOString();
    const entry = Object.freeze({
      from: this.#status,
      to: nextStatus,
      reason,
      at: now,
    });
    this.#status = nextStatus;
    this.#updatedAt = now;
    this.#history.push(entry);
  }

  /**
   * Reconstruye una instancia `Transaction` desde una instantánea persistida (p. ej. SQLite/disco)
   * preservando historial y estado exacto sin re-ejecutar efectos secundarios.
   *
   * @param {{
   *   id: string,
   *   idempotencyKey: string,
   *   pair: string,
   *   sourceAmount: { minorUnits: string, currency: string },
   *   expectedRate: number,
   *   status: TransactionStatus,
   *   executedRate: number | null,
   *   settledAmount: { minorUnits: string, currency: string } | null,
   *   hedgeBuffer: { minorUnits: string, currency: string } | null,
   *   slippageBps: number | null,
   *   riskAssessment: ReturnType<RiskAssessment['toJSON']> | null,
   *   failureReason: string | null,
   *   metadata: Record<string, unknown>,
   *   createdAt: string,
   *   updatedAt: string,
   *   history: readonly TransactionAuditEntry[],
   * }} snapshot
   * @returns {Transaction}
   */
  static rehydrate(snapshot) {
    const tx = new Transaction({
      id: snapshot.id,
      idempotencyKey: IdempotencyKey.from(snapshot.idempotencyKey),
      pair: CurrencyPair.fromString(snapshot.pair),
      sourceAmount: Money.fromMinorUnits(BigInt(snapshot.sourceAmount.minorUnits), snapshot.sourceAmount.currency),
      expectedRate: snapshot.expectedRate,
      metadata: snapshot.metadata,
      createdAt: snapshot.createdAt,
    });

    tx.#status = snapshot.status;
    tx.#executedRate = snapshot.executedRate;
    tx.#settledAmount = snapshot.settledAmount
      ? Money.fromMinorUnits(BigInt(snapshot.settledAmount.minorUnits), snapshot.settledAmount.currency)
      : null;
    tx.#hedgeBuffer = snapshot.hedgeBuffer
      ? Money.fromMinorUnits(BigInt(snapshot.hedgeBuffer.minorUnits), snapshot.hedgeBuffer.currency)
      : null;
    tx.#slippageBps = snapshot.slippageBps;
    tx.#riskAssessment = snapshot.riskAssessment ? new RiskAssessment(snapshot.riskAssessment) : null;
    tx.#failureReason = snapshot.failureReason;
    tx.#updatedAt = snapshot.updatedAt;
    tx.#history = snapshot.history.map((entry) => Object.freeze({ ...entry }));

    return tx;
  }

  /**
   * Serialización estructurada completa para ledger inmutable, logs JSON y respuestas HTTP.
   */
  toJSON() {
    return {
      id: this.id,
      idempotencyKey: this.idempotencyKey.toJSON(),
      pair: this.pair.toString(),
      sourceAmount: this.sourceAmount.toJSON(),
      expectedRate: this.expectedRate,
      status: this.#status,
      executedRate: this.#executedRate,
      settledAmount: this.#settledAmount ? this.#settledAmount.toJSON() : null,
      hedgeBuffer: this.#hedgeBuffer ? this.#hedgeBuffer.toJSON() : null,
      slippageBps: this.#slippageBps,
      riskAssessment: this.#riskAssessment ? this.#riskAssessment.toJSON() : null,
      failureReason: this.#failureReason,
      metadata: this.metadata,
      createdAt: this.createdAt,
      updatedAt: this.#updatedAt,
      history: this.history,
    };
  }
}
