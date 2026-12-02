/**
 * @fileoverview Value Object inmutable `Money` basado en aritmética entera (`BigInt`).
 *
 * NOTA PEDAGÓGICA DE ARQUITECTURA:
 * ¿Por qué NUNCA usar `number` (IEEE-754 float64) para representar dinero en producción?
 * En JavaScript, `0.1 + 0.2 === 0.30000000000000004` porque los flotantes binarios no
 * pueden representar exactamente fracciones decimales como 1/10. En un motor FX que
 * liquida miles de operaciones diarias, esos micro-errores se acumulan generando
 * descuadres contables (reconciliation breaks) imposibles de auditar.
 *
 * Solución de grado bancario:
 * 1. Almacenamos el monto en **unidades mínimas enteras (`BigInt`)** (ej. centavos para USD,
 *    yenes enteros para JPY, satoshis/microunidades para crypto/stablecoins).
 * 2. Al multiplicar por tasas FX o basis points, usamos aritmética entera escalada y
 *    **Redondeo Bancario (Round Half-to-Even)**, que elimina el sesgo estadístico al alza
 *    del redondeo escolar (`Math.round`) sobre grandes volúmenes.
 * 3. El objeto se congela (`Object.freeze`) garantizando inmutabilidad: toda operación
 *    devuelve una nueva instancia en lugar de mutar estado compartido.
 */

import { CurrencyMismatchError, InvalidMoneyError } from '../errors/DomainError.js';

/**
 * Registro de escalas decimales por código de divisa (ISO-4217 + stablecoins comunes).
 * Si una divisa ISO válida de 3 letras no está explícitamente aquí, se asume escala 2.
 * @type {Readonly<Record<string, number>>}
 */
export const CURRENCY_SCALES = Object.freeze({
  USD: 2,
  EUR: 2,
  GBP: 2,
  VES: 2,
  COP: 2,
  MXN: 2,
  BRL: 2,
  CAD: 2,
  CHF: 2,
  AUD: 2,
  JPY: 0,
  KRW: 0,
  CLP: 0,
  BHD: 3,
  KWD: 3,
  OMR: 3,
  USDC: 6,
  USDT: 6,
});

const CURRENCY_CODE_REGEX = /^[A-Z]{3,4}$/;
const DECIMAL_STRING_REGEX = /^([+-])?(\d+)(?:\.(\d+))?$/;
const RATE_PRECISION_DIGITS = 12;
const RATE_SCALE_FACTOR = 10n ** BigInt(RATE_PRECISION_DIGITS);
const BPS_DENOMINATOR = 10_000n;

/**
 * Divide `numerator / denominator` (`denominator > 0n`) aplicando Redondeo Bancario
 * (Round Half-to-Even): en caso de empate exacto (`.5`), redondea hacia el entero PAR más cercano.
 *
 * @param {bigint} numerator
 * @param {bigint} denominator
 * @returns {bigint}
 */
function divideHalfToEven(numerator, denominator) {
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;

  if (remainder === 0n) {
    return quotient;
  }

  const absRemainderTwice = (remainder < 0n ? -remainder : remainder) * 2n;

  if (absRemainderTwice < denominator) {
    return quotient;
  }

  const sign = numerator < 0n ? -1n : 1n;

  if (absRemainderTwice > denominator) {
    return quotient + sign;
  }

  // Empate exacto (.5): redondeamos solo si el cociente actual es impar para llevarlo a par.
  const isOdd = (quotient < 0n ? -quotient : quotient) % 2n === 1n;
  return isOdd ? quotient + sign : quotient;
}

/**
 * Convierte una tasa decimal positiva (string o number) a un BigInt escalado por `10^12`
 * sin pasar por aritmética flotante imprecisa en el paso de multiplicación.
 *
 * @param {number | string} rate
 * @returns {bigint}
 */
function parseRateToScaledBigInt(rate) {
  let raw;
  if (typeof rate === 'number') {
    if (!Number.isFinite(rate) || rate <= 0) {
      throw new InvalidMoneyError('La tasa de cambio debe ser un número finito mayor a 0.', { rate });
    }
    // `toFixed(12)` evita notación científica (ej. 1e-7) en tasas muy pequeñas.
    raw = rate.toFixed(RATE_PRECISION_DIGITS);
  } else if (typeof rate === 'string') {
    raw = rate.trim();
  } else {
    throw new InvalidMoneyError('La tasa de cambio debe ser un número o string decimal.', { rate });
  }

  const match = DECIMAL_STRING_REGEX.exec(raw);
  if (!match || match[1] === '-') {
    throw new InvalidMoneyError('Formato de tasa de cambio inválido o negativo.', { rate });
  }

  const intPart = match[2];
  const fracPart = (match[3] ?? '').slice(0, RATE_PRECISION_DIGITS).padEnd(RATE_PRECISION_DIGITS, '0');
  const scaled = BigInt(`${intPart}${fracPart}`);

  if (scaled <= 0n) {
    throw new InvalidMoneyError('La tasa de cambio debe ser estrictamente positiva.', { rate });
  }

  return scaled;
}

/**
 * Value Object que representa una cantidad monetaria exacta asociada a una divisa.
 */
export class Money {
  /** @readonly @type {bigint} */
  minorUnits;

  /** @readonly @type {string} */
  currency;

  /** @readonly @type {number} */
  scale;

  /**
   * Preferir las factorías `Money.fromDecimal()`, `Money.fromMinorUnits()` o `Money.zero()`.
   * @param {bigint} minorUnits - Monto exacto en unidades mínimas de la divisa.
   * @param {string} currency - Código de divisa en mayúsculas (ej. `'USD'`, `'EUR'`, `'JPY'`).
   * @param {number} [scale] - Escala decimal opcional (por defecto según `CURRENCY_SCALES`).
   */
  constructor(minorUnits, currency, scale) {
    if (typeof minorUnits !== 'bigint') {
      throw new InvalidMoneyError('minorUnits debe ser un BigInt exacto.', { minorUnits });
    }

    const normalizedCurrency = Money.normalizeCurrency(currency);
    const resolvedScale = scale ?? Money.getScaleForCurrency(normalizedCurrency);

    if (!Number.isInteger(resolvedScale) || resolvedScale < 0 || resolvedScale > 8) {
      throw new InvalidMoneyError('La escala decimal debe ser un entero entre 0 y 8.', {
        scale: resolvedScale,
      });
    }

    this.minorUnits = minorUnits;
    this.currency = normalizedCurrency;
    this.scale = resolvedScale;

    Object.freeze(this);
  }

  /**
   * Normaliza y valida un código de divisa.
   * @param {string} currency
   * @returns {string}
   */
  static normalizeCurrency(currency) {
    if (typeof currency !== 'string') {
      throw new InvalidMoneyError('El código de divisa debe ser un string.', { currency });
    }
    const normalized = currency.trim().toUpperCase();
    if (!CURRENCY_CODE_REGEX.test(normalized)) {
      throw new InvalidMoneyError(
        `Código de divisa inválido '${currency}'. Debe tener 3 o 4 letras mayúsculas (ej. USD, EUR, USDC).`,
        { currency },
      );
    }
    return normalized;
  }

  /**
   * Obtiene la cantidad de decimales estándar para la divisa dada.
   * @param {string} currency
   * @returns {number}
   */
  static getScaleForCurrency(currency) {
    const normalized = Money.normalizeCurrency(currency);
    return CURRENCY_SCALES[normalized] ?? 2;
  }

  /**
   * Crea un `Money` directamente desde sus unidades mínimas enteras (`bigint` o entero seguro).
   * @param {bigint | number} minorUnits
   * @param {string} currency
   * @returns {Money}
   */
  static fromMinorUnits(minorUnits, currency) {
    if (typeof minorUnits === 'number') {
      if (!Number.isSafeInteger(minorUnits)) {
        throw new InvalidMoneyError(
          'Si pasa un number a fromMinorUnits, debe ser un entero seguro (Number.isSafeInteger). Use BigInt para montos mayores.',
          { minorUnits },
        );
      }
      return new Money(BigInt(minorUnits), currency);
    }
    return new Money(minorUnits, currency);
  }

  /**
   * Crea un `Money` desde un valor decimal exacto (`string` recomendado, o `number` finito).
   * Rechaza silenciosamente truncar decimales que excedan la escala de la divisa para
   * evitar pérdidas inadvertidas de precisión en entrada de datos.
   *
   * @param {string | number} amount - Ej: `'125.50'`, `100`, `'0.1'`.
   * @param {string} currency - Ej: `'USD'`, `'JPY'`.
   * @returns {Money}
   */
  static fromDecimal(amount, currency) {
    const normalizedCurrency = Money.normalizeCurrency(currency);
    const scale = Money.getScaleForCurrency(normalizedCurrency);

    let raw;
    if (typeof amount === 'number') {
      if (!Number.isFinite(amount)) {
        throw new InvalidMoneyError('El monto numérico debe ser finito (no NaN ni Infinity).', { amount });
      }
      const str = String(amount);
      raw = /[eE]/.test(str) ? amount.toFixed(Math.min(20, Math.max(scale + 2, 12))).replace(/\.?0+$/, '') : str;
    } else if (typeof amount === 'string') {
      raw = amount.trim();
    } else {
      throw new InvalidMoneyError('El monto debe ser un string decimal o un número finito.', { amount });
    }

    const match = DECIMAL_STRING_REGEX.exec(raw);
    if (!match) {
      throw new InvalidMoneyError(`Formato de monto decimal inválido: '${raw}'.`, {
        amount,
        currency: normalizedCurrency,
      });
    }

    const sign = match[1] === '-' ? -1n : 1n;
    const integerPart = match[2];
    const fractionalPart = match[3] ?? '';

    if (fractionalPart.length > scale) {
      throw new InvalidMoneyError(
        `El monto '${raw}' excede la precisión máxima de ${scale} decimales permitida para ${normalizedCurrency}.`,
        { amount: raw, currency: normalizedCurrency, maxScale: scale },
      );
    }

    const paddedFraction = fractionalPart.padEnd(scale, '0');
    const minorUnits = sign * BigInt(`${integerPart}${paddedFraction}`);

    return new Money(minorUnits, normalizedCurrency, scale);
  }

  /**
   * Crea un monto cero en la divisa indicada.
   * @param {string} currency
   * @returns {Money}
   */
  static zero(currency) {
    return new Money(0n, currency);
  }

  /**
   * Verifica que ambos montos compartan la misma divisa antes de operar o comparar.
   * @param {Money} other
   */
  #assertSameCurrency(other) {
    if (!(other instanceof Money)) {
      throw new InvalidMoneyError('El operando debe ser una instancia de Money.');
    }
    if (this.currency !== other.currency) {
      throw new CurrencyMismatchError(this.currency, other.currency);
    }
  }

  /**
   * Suma exacta de dos montos en la misma divisa.
   * @param {Money} other
   * @returns {Money}
   */
  add(other) {
    this.#assertSameCurrency(other);
    return new Money(this.minorUnits + other.minorUnits, this.currency, this.scale);
  }

  /**
   * Resta exacta de dos montos en la misma divisa.
   * @param {Money} other
   * @returns {Money}
   */
  subtract(other) {
    this.#assertSameCurrency(other);
    return new Money(this.minorUnits - other.minorUnits, this.currency, this.scale);
  }

  /**
   * Convierte este monto a `targetCurrency` multiplicando por una tasa FX (`quote per base`)
   * utilizando aritmética BigInt escalada y Redondeo Bancario (Half-to-Even).
   *
   * @param {number | string} rate - Tasa FX positiva (unidades de `targetCurrency` por 1 unidad de `this.currency`).
   * @param {string} targetCurrency - Divisa destino de la liquidación.
   * @returns {Money}
   */
  convertWithRate(rate, targetCurrency) {
    const normalizedTarget = Money.normalizeCurrency(targetCurrency);
    const targetScale = Money.getScaleForCurrency(normalizedTarget);
    const scaledRate = parseRateToScaledBigInt(rate);

    // Ajuste de escala entre divisas (ej. USD escala 2 -> JPY escala 0, o USD escala 2 -> BHD escala 3)
    const scaleDelta = targetScale - this.scale;

    /** @type {bigint} */
    let numerator;
    /** @type {bigint} */
    let denominator;

    if (scaleDelta >= 0) {
      numerator = this.minorUnits * scaledRate * 10n ** BigInt(scaleDelta);
      denominator = RATE_SCALE_FACTOR;
    } else {
      numerator = this.minorUnits * scaledRate;
      denominator = RATE_SCALE_FACTOR * 10n ** BigInt(-scaleDelta);
    }

    const convertedMinorUnits = divideHalfToEven(numerator, denominator);
    return new Money(convertedMinorUnits, normalizedTarget, targetScale);
  }

  /**
   * Calcula una proporción en basis points (1 bps = 0.01% = 1/10000) de este monto
   * usando Redondeo Bancario (útil para comisiones y buffers de cobertura/hedge).
   *
   * @param {number} bps - Basis points enteros o finitos (ej. `50` = 0.50%).
   * @returns {Money}
   */
  multiplyByBps(bps) {
    if (typeof bps !== 'number' || !Number.isFinite(bps) || bps < 0) {
      throw new InvalidMoneyError('Los basis points (bps) deben ser un número finito mayor o igual a 0.', {
        bps,
      });
    }
    // Escalamos bps a centésimas de bps para admitir valores fraccionarios como 12.5 bps con exactitud
    const bpsMicro = BigInt(Math.round(bps * 100));
    const numerator = this.minorUnits * bpsMicro;
    const denominator = BPS_DENOMINATOR * 100n;
    return new Money(divideHalfToEven(numerator, denominator), this.currency, this.scale);
  }

  /** @returns {Money} */
  abs() {
    return this.minorUnits < 0n ? new Money(-this.minorUnits, this.currency, this.scale) : this;
  }

  /** @returns {Money} */
  negate() {
    return new Money(-this.minorUnits, this.currency, this.scale);
  }

  /** @returns {boolean} */
  isZero() {
    return this.minorUnits === 0n;
  }

  /** @returns {boolean} */
  isPositive() {
    return this.minorUnits > 0n;
  }

  /** @returns {boolean} */
  isNegative() {
    return this.minorUnits < 0n;
  }

  /**
   * Igualdad por valor (característica definitoria de un Value Object en DDD).
   * @param {unknown} other
   * @returns {boolean}
   */
  equals(other) {
    return (
      other instanceof Money &&
      this.currency === other.currency &&
      this.scale === other.scale &&
      this.minorUnits === other.minorUnits
    );
  }

  /**
   * Compara dos montos de la misma divisa. Devuelve -1, 0 o 1.
   * @param {Money} other
   * @returns {-1 | 0 | 1}
   */
  compareTo(other) {
    this.#assertSameCurrency(other);
    if (this.minorUnits < other.minorUnits) return -1;
    if (this.minorUnits > other.minorUnits) return 1;
    return 0;
  }

  /**
   * @param {Money} other
   * @returns {boolean}
   */
  isGreaterThan(other) {
    return this.compareTo(other) === 1;
  }

  /**
   * @param {Money} other
   * @returns {boolean}
   */
  isGreaterThanOrEqual(other) {
    return this.compareTo(other) >= 0;
  }

  /**
   * @param {Money} other
   * @returns {boolean}
   */
  isLessThan(other) {
    return this.compareTo(other) === -1;
  }

  /**
   * Representación decimal exacta (ej. `'125.50'`, `'-0.05'`, `'1000'`).
   * @returns {string}
   */
  toDecimalString() {
    const isNeg = this.minorUnits < 0n;
    const absUnits = isNeg ? -this.minorUnits : this.minorUnits;
    const signPrefix = isNeg ? '-' : '';

    if (this.scale === 0) {
      return `${signPrefix}${absUnits.toString()}`;
    }

    const digits = absUnits.toString().padStart(this.scale + 1, '0');
    const splitIndex = digits.length - this.scale;
    const intPart = digits.slice(0, splitIndex);
    const fracPart = digits.slice(splitIndex);
    return `${signPrefix}${intPart}.${fracPart}`;
  }

  /** @returns {string} */
  toString() {
    return `${this.toDecimalString()} ${this.currency}`;
  }

  /**
   * Serialización segura para JSON: `BigInt` se convierte a string para evitar
   * `TypeError: Do not know how to serialize a BigInt` en `JSON.stringify()`.
   * @returns {{ minorUnits: string, currency: string, scale: number, amount: string }}
   */
  toJSON() {
    return {
      minorUnits: this.minorUnits.toString(),
      currency: this.currency,
      scale: this.scale,
      amount: this.toDecimalString(),
    };
  }
}
