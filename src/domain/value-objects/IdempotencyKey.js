/**
 * @fileoverview Value Object inmutable `IdempotencyKey`.
 *
 * NOTA PEDAGÓGICA DE ARQUITECTURA:
 * En arquitecturas basadas en webhooks, la red garantiza entrega "al menos una vez"
 * (*at-least-once delivery*): si un timeout ocurre justo cuando nuestro servidor
 * terminó de liquidar una transferencia, el emisor reintentará el mismo webhook.
 *
 * Sin un Value Object estricto para `X-Idempotency-Key`:
 * - Claves vacías o demasiado cortas (`"1"`, `""`) colisionan entre clientes distintos.
 * - Espacios accidentales (`"tx-123 "` vs `"tx-123"`) evaden la deduplicación y
 *   provocan cobros o liquidaciones duplicadas.
 * - Caracteres de control o longitudes arbitrarias pueden usarse para inyección en logs o DoS.
 */

import { randomUUID } from 'node:crypto';
import { InvalidIdempotencyKeyError } from '../errors/DomainError.js';

const MIN_LENGTH = 8;
const MAX_LENGTH = 128;
const ALLOWED_PATTERN = /^[a-zA-Z0-9._:-]+$/;

/**
 * Representa una clave de idempotencia validada y normalizada.
 */
export class IdempotencyKey {
  /** @readonly @type {string} */
  value;

  /**
   * @param {string} rawValue
   */
  constructor(rawValue) {
    if (typeof rawValue !== 'string') {
      throw new InvalidIdempotencyKeyError('La clave de idempotencia debe ser un string.', {
        receivedType: typeof rawValue,
      });
    }

    const normalized = rawValue.trim();

    if (normalized.length < MIN_LENGTH || normalized.length > MAX_LENGTH) {
      throw new InvalidIdempotencyKeyError(
        `La clave de idempotencia debe tener entre ${MIN_LENGTH} y ${MAX_LENGTH} caracteres.`,
        { length: normalized.length, minLength: MIN_LENGTH, maxLength: MAX_LENGTH },
      );
    }

    if (!ALLOWED_PATTERN.test(normalized)) {
      throw new InvalidIdempotencyKeyError(
        'La clave de idempotencia solo puede contener caracteres alfanuméricos y . _ : -',
        { value: normalized },
      );
    }

    this.value = normalized;
    Object.freeze(this);
  }

  /**
   * Factoría semántica desde un valor externo (ej. cabecera HTTP `X-Idempotency-Key`).
   * @param {string} rawValue
   * @returns {IdempotencyKey}
   */
  static from(rawValue) {
    return new IdempotencyKey(rawValue);
  }

  /**
   * Genera una nueva clave de idempotencia criptográficamente única (UUID v4).
   * @param {string} [prefix='idem']
   * @returns {IdempotencyKey}
   */
  static generate(prefix = 'idem') {
    return new IdempotencyKey(`${prefix}_${randomUUID()}`);
  }

  /**
   * @param {unknown} other
   * @returns {boolean}
   */
  equals(other) {
    return other instanceof IdempotencyKey && this.value === other.value;
  }

  /** @returns {string} */
  toString() {
    return this.value;
  }

  /** @returns {string} */
  toJSON() {
    return this.value;
  }
}
