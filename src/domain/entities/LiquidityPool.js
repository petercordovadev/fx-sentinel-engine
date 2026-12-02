/**
 * @fileoverview Entidad de Dominio `LiquidityPool` con reserva en dos fases.
 *
 * NOTA PEDAGÓGICA DE ARQUITECTURA:
 * En un motor de liquidación concurrente, descontar saldo directamente antes de
 * confirmar una operación externa (tasa FX + evaluación IA) genera dos fallos graves:
 * 1. Si la operación falla a mitad de camino, hay que "reembolsar" con riesgo de error.
 * 2. Si no se bloquea el saldo previamente, dos peticiones concurrentes pueden pasar
 *    la validación de fondos y producir un sobregiro (*TOCTOU / double-spend*).
 *
 * `LiquidityPool` implementa el patrón **Reserva en Dos Fases (Reserve -> Commit / Release)**:
 * - `reserve(amount)`: mueve fondos de `available` a `reserved` de forma validada.
 * - `commitReservation(amount)`: consume definitivamente el saldo reservado tras liquidar.
 * - `releaseReservation(amount)`: devuelve el saldo a `available` si la transacción se rechaza.
 */

import {
  CurrencyMismatchError,
  InsufficientLiquidityError,
  InvalidMoneyError,
} from '../errors/DomainError.js';
import { Money } from '../value-objects/Money.js';

/**
 * Representa un fondo de liquidez disponible para liquidar una divisa específica.
 */
export class LiquidityPool {
  /** @readonly @type {string} */
  id;

  /** @readonly @type {string} */
  currency;

  /** @type {Money} */
  #available;

  /** @type {Money} */
  #reserved;

  /** @type {string} */
  #updatedAt;

  /**
   * @param {{
   *   id: string,
   *   available: Money,
   *   reserved?: Money,
   *   updatedAt?: string,
   * }} params
   */
  constructor({ id, available, reserved, updatedAt }) {
    if (typeof id !== 'string' || id.trim().length === 0) {
      throw new InvalidMoneyError('El identificador del LiquidityPool es obligatorio.');
    }
    if (!(available instanceof Money)) {
      throw new InvalidMoneyError('`available` debe ser una instancia válida de Money.');
    }
    if (available.isNegative()) {
      throw new InvalidMoneyError('La liquidez disponible inicial no puede ser negativa.', {
        available: available.toString(),
      });
    }

    const initialReserved = reserved ?? Money.zero(available.currency);
    if (!(initialReserved instanceof Money)) {
      throw new InvalidMoneyError('`reserved` debe ser una instancia válida de Money.');
    }
    if (initialReserved.currency !== available.currency) {
      throw new CurrencyMismatchError(available.currency, initialReserved.currency);
    }
    if (initialReserved.isNegative()) {
      throw new InvalidMoneyError('La liquidez reservada inicial no puede ser negativa.', {
        reserved: initialReserved.toString(),
      });
    }

    this.id = id.trim();
    this.currency = available.currency;
    this.#available = available;
    this.#reserved = initialReserved;
    this.#updatedAt = updatedAt ?? new Date().toISOString();
  }

  /** @returns {Money} */
  get available() {
    return this.#available;
  }

  /** @returns {Money} */
  get reserved() {
    return this.#reserved;
  }

  /** @returns {string} */
  get updatedAt() {
    return this.#updatedAt;
  }

  /**
   * Liquidez total bajo custodia (`available + reserved`).
   * @returns {Money}
   */
  totalLiquidity() {
    return this.#available.add(this.#reserved);
  }

  /**
   * Fracción de liquidez actualmente comprometida en reservas en vuelo (`0` a `1`).
   * @returns {number}
   */
  utilizationRatio() {
    const total = this.totalLiquidity().minorUnits;
    if (total === 0n) return 0;
    // Calculamos con 4 decimales de precisión antes de convertir a float para métricas
    const ratioScaled = (this.#reserved.minorUnits * 10_000n) / total;
    return Number(ratioScaled) / 10_000;
  }

  /**
   * Verifica si existe liquidez disponible suficiente para cubrir `amount`.
   * @param {Money} amount
   * @returns {boolean}
   */
  canReserve(amount) {
    this.#assertPositiveSameCurrency(amount);
    return this.#available.isGreaterThanOrEqual(amount);
  }

  /**
   * Fase 1: Bloquea liquidez para una transacción en curso.
   * @param {Money} amount
   * @returns {void}
   */
  reserve(amount) {
    this.#assertPositiveSameCurrency(amount);

    if (!this.#available.isGreaterThanOrEqual(amount)) {
      throw new InsufficientLiquidityError({
        poolId: this.id,
        currency: this.currency,
        requested: amount.toString(),
        available: this.#available.toString(),
      });
    }

    this.#available = this.#available.subtract(amount);
    this.#reserved = this.#reserved.add(amount);
    this.#updatedAt = new Date().toISOString();
  }

  /**
   * Fase 2A (Éxito): Confirma y descuenta definitivamente los fondos reservados.
   * @param {Money} amount
   * @returns {void}
   */
  commitReservation(amount) {
    this.#assertPositiveSameCurrency(amount);

    if (!this.#reserved.isGreaterThanOrEqual(amount)) {
      throw new InsufficientLiquidityError({
        poolId: this.id,
        currency: this.currency,
        requested: amount.toString(),
        available: this.#reserved.toString(),
      });
    }

    this.#reserved = this.#reserved.subtract(amount);
    this.#updatedAt = new Date().toISOString();
  }

  /**
   * Fase 2B (Compensación/Rollback): Libera fondos reservados de vuelta a `available`.
   * @param {Money} amount
   * @returns {void}
   */
  releaseReservation(amount) {
    this.#assertPositiveSameCurrency(amount);

    if (!this.#reserved.isGreaterThanOrEqual(amount)) {
      throw new InsufficientLiquidityError({
        poolId: this.id,
        currency: this.currency,
        requested: amount.toString(),
        available: this.#reserved.toString(),
      });
    }

    this.#reserved = this.#reserved.subtract(amount);
    this.#available = this.#available.add(amount);
    this.#updatedAt = new Date().toISOString();
  }

  /**
   * Inyecta nueva liquidez disponible al pool (fondeo / rebalanceo de tesorería).
   * @param {Money} amount
   * @returns {void}
   */
  deposit(amount) {
    this.#assertPositiveSameCurrency(amount);
    this.#available = this.#available.add(amount);
    this.#updatedAt = new Date().toISOString();
  }

  /**
   * @param {Money} amount
   */
  #assertPositiveSameCurrency(amount) {
    if (!(amount instanceof Money)) {
      throw new InvalidMoneyError('El monto de operación debe ser una instancia de Money.');
    }
    if (amount.currency !== this.currency) {
      throw new CurrencyMismatchError(this.currency, amount.currency);
    }
    if (!amount.isPositive()) {
      throw new InvalidMoneyError('El monto de operación sobre el pool debe ser estrictamente positivo.', {
        amount: amount.toString(),
      });
    }
  }

  /**
   * Instantánea inmutable del estado del pool para persistencia y observabilidad.
   * @returns {Readonly<{
   *   id: string,
   *   currency: string,
   *   available: ReturnType<Money['toJSON']>,
   *   reserved: ReturnType<Money['toJSON']>,
   *   total: ReturnType<Money['toJSON']>,
   *   utilizationRatio: number,
   *   updatedAt: string,
   * }>}
   */
  snapshot() {
    return Object.freeze({
      id: this.id,
      currency: this.currency,
      available: this.#available.toJSON(),
      reserved: this.#reserved.toJSON(),
      total: this.totalLiquidity().toJSON(),
      utilizationRatio: this.utilizationRatio(),
      updatedAt: this.#updatedAt,
    });
  }

  /**
   * Alias estándar para `JSON.stringify`.
   */
  toJSON() {
    return this.snapshot();
  }
}
