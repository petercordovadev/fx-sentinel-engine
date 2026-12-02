/**
 * @fileoverview Value Object inmutable `CurrencyPair` (`BASE/QUOTE`).
 *
 * NOTA PEDAGÓGICA DE ARQUITECTURA:
 * En operaciones FX, pasar dos strings sueltos (`from`, `to`) por todo el sistema
 * provoca uno de los bugs más costosos en fintech: invertir el orden del par y
 * multiplicar por una tasa cuando correspondía dividir.
 * `CurrencyPair` garantiza:
 * - Divisas normalizadas y validadas desde el borde del dominio.
 * - Prohibición de pares degenerados (`USD/USD`).
 * - Semántica inequívoca: la tasa FX siempre expresa cuántas unidades de `quote`
 *   equivalen a 1 unidad de `base`.
 */

import { InvalidCurrencyPairError } from '../errors/DomainError.js';
import { Money } from './Money.js';

/**
 * Representa un par de divisas negociable en formato `BASE/QUOTE` (ej. `USD/EUR`).
 */
export class CurrencyPair {
  /** @readonly @type {string} */
  base;

  /** @readonly @type {string} */
  quote;

  /** @readonly @type {string} */
  symbol;

  /**
   * @param {string} base - Divisa origen/base (ej. `'USD'`).
   * @param {string} quote - Divisa destino/cotizada (ej. `'EUR'`).
   */
  constructor(base, quote) {
    let normalizedBase;
    let normalizedQuote;

    try {
      normalizedBase = Money.normalizeCurrency(base);
      normalizedQuote = Money.normalizeCurrency(quote);
    } catch (error) {
      throw new InvalidCurrencyPairError(
        `Par de divisas inválido ('${String(base)}/${String(quote)}'): ${error instanceof Error ? error.message : String(error)}`,
        { base, quote },
      );
    }

    if (normalizedBase === normalizedQuote) {
      throw new InvalidCurrencyPairError(
        `La divisa base y la divisa cotizada no pueden ser iguales (${normalizedBase}/${normalizedQuote}).`,
        { base: normalizedBase, quote: normalizedQuote },
      );
    }

    this.base = normalizedBase;
    this.quote = normalizedQuote;
    this.symbol = `${normalizedBase}/${normalizedQuote}`;

    Object.freeze(this);
  }

  /**
   * Construye un `CurrencyPair` desde notación estándar `'USD/EUR'` o `'USD-EUR'`.
   * @param {string} rawPair
   * @returns {CurrencyPair}
   */
  static fromString(rawPair) {
    if (typeof rawPair !== 'string') {
      throw new InvalidCurrencyPairError('El par de divisas debe ser un string (ej. "USD/EUR").', {
        rawPair,
      });
    }

    const parts = rawPair.trim().split(/[/-]/);
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw new InvalidCurrencyPairError(
        `Formato de par de divisas inválido: '${rawPair}'. Use el formato BASE/QUOTE (ej. USD/EUR).`,
        { rawPair },
      );
    }

    return new CurrencyPair(parts[0], parts[1]);
  }

  /**
   * Devuelve el par inverso (`QUOTE/BASE`).
   * @returns {CurrencyPair}
   */
  inverse() {
    return new CurrencyPair(this.quote, this.base);
  }

  /**
   * @param {unknown} other
   * @returns {boolean}
   */
  equals(other) {
    return (
      other instanceof CurrencyPair &&
      this.base === other.base &&
      this.quote === other.quote
    );
  }

  /** @returns {string} */
  toString() {
    return this.symbol;
  }

  /**
   * @returns {{ base: string, quote: string, symbol: string }}
   */
  toJSON() {
    return {
      base: this.base,
      quote: this.quote,
      symbol: this.symbol,
    };
  }
}
