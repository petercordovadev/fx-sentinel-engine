/**
 * @fileoverview Servicio de Dominio `SlippagePolicy` (Cobertura contra volatilidad cambiaria).
 *
 * NOTA PEDAGÓGICA DE ARQUITECTURA:
 * En Domain-Driven Design (DDD), cuando una regla de negocio involucra múltiples
 * conceptos del dominio (`CurrencyPair`, `Money`, tasas cotizadas vs ejecutadas y
 * políticas de tesorería) sin pertenecer exclusivamente a una sola entidad, la
 * modelamos como un **Domain Service puro** (sin I/O, sin red, 100% determinista).
 *
 * Conceptos clave de tesorería FX implementados aquí:
 * 1. **Basis Points (bps)**: 1 bps = 0.01% = 0.0001. Se usa en banca en lugar de
 *    porcentajes decimales porque elimina ambigüedades ("50 bps" = 0.50%).
 * 2. **Slippage Direccional**:
 *    Al convertir `BASE -> QUOTE` con tasa `quote/base`:
 *    - Si `executedRate < expectedRate`, recibimos MENOS dinero del esperado:
 *      **slippage adverso** (`slippageBps > 0`).
 *    - Si `executedRate > expectedRate`, el mercado se movió a nuestro favor:
 *      **slippage favorable** (`slippageBps < 0`), que nunca debe rechazar la operación.
 * 3. **Bandas de protección**:
 *    - `<= autoHedgeThresholdBps`: `APPROVED` (volatilidad normal).
 *    - `> autoHedgeThresholdBps` y `<= maxSlippageBps`: `APPROVED_WITH_HEDGE`
 *      (se calcula un `hedgeBuffer` exacto en divisa destino para absorber la brecha).
 *    - `> maxSlippageBps`: `REJECTED` (protección contra flash-crash o feeds corruptos).
 */

import {
  CurrencyMismatchError,
  ExcessiveSlippageError,
  InvalidMoneyError,
} from '../errors/DomainError.js';
import { CurrencyPair } from '../value-objects/CurrencyPair.js';
import { Money } from '../value-objects/Money.js';

/**
 * Veredictos posibles de la política de slippage.
 * @readonly
 * @enum {string}
 */
export const SLIPPAGE_VERDICTS = Object.freeze({
  APPROVED: 'APPROVED',
  APPROVED_WITH_HEDGE: 'APPROVED_WITH_HEDGE',
  REJECTED: 'REJECTED',
});

/** @typedef {'APPROVED' | 'APPROVED_WITH_HEDGE' | 'REJECTED'} SlippageVerdict */

/**
 * @typedef {Readonly<{
 *   pair: string,
 *   verdict: SlippageVerdict,
 *   slippageBps: number,
 *   isAdverse: boolean,
 *   expectedRate: number,
 *   executedRate: number,
 *   expectedOutput: Money,
 *   executedOutput: Money,
 *   varianceAmount: Money,
 *   hedgeBuffer: Money,
 *   maxAllowedBps: number,
 *   autoHedgeThresholdBps: number,
 * }>} SlippageEvaluation
 */

/**
 * Política de dominio pura para evaluar y limitar la desviación cambiaria (slippage).
 */
export class SlippagePolicy {
  /** @readonly @type {number} */
  maxSlippageBps;

  /** @readonly @type {number} */
  autoHedgeThresholdBps;

  /**
   * @param {{
   *   maxSlippageBps?: number,
   *   autoHedgeThresholdBps?: number,
   * }} [options={}]
   */
  constructor({ maxSlippageBps = 50, autoHedgeThresholdBps = 20 } = {}) {
    if (!Number.isFinite(maxSlippageBps) || maxSlippageBps < 0) {
      throw new InvalidMoneyError('`maxSlippageBps` debe ser un número finito mayor o igual a 0.', {
        maxSlippageBps,
      });
    }
    if (
      !Number.isFinite(autoHedgeThresholdBps) ||
      autoHedgeThresholdBps < 0 ||
      autoHedgeThresholdBps > maxSlippageBps
    ) {
      throw new InvalidMoneyError(
        '`autoHedgeThresholdBps` debe estar entre 0 y `maxSlippageBps`.',
        { autoHedgeThresholdBps, maxSlippageBps },
      );
    }

    this.maxSlippageBps = maxSlippageBps;
    this.autoHedgeThresholdBps = autoHedgeThresholdBps;
    Object.freeze(this);
  }

  /**
   * Calcula el slippage direccional en basis points (bps).
   * Positivo = adverso (tasa ejecutada menor que esperada).
   * Negativo = favorable (tasa ejecutada mayor que esperada).
   *
   * @param {number} expectedRate
   * @param {number} executedRate
   * @returns {number}
   */
  static calculateSlippageBps(expectedRate, executedRate) {
    if (!Number.isFinite(expectedRate) || expectedRate <= 0) {
      throw new InvalidMoneyError('`expectedRate` debe ser un número finito mayor a 0.', {
        expectedRate,
      });
    }
    if (!Number.isFinite(executedRate) || executedRate <= 0) {
      throw new InvalidMoneyError('`executedRate` debe ser un número finito mayor a 0.', {
        executedRate,
      });
    }

    const rawBps = ((expectedRate - executedRate) / expectedRate) * 10_000;
    // Redondeo a 2 decimales de bps para precisión auditable sin ruido IEEE-754 (ej. 25.00 bps)
    const normalized = Math.round(rawBps * 100) / 100;
    return Object.is(normalized, -0) ? 0 : normalized;
  }

  /**
   * Evalúa el impacto financiero del slippage y determina si requiere cobertura (hedge)
   * o rechazo por volatilidad extrema.
   *
   * @param {{
   *   pair: CurrencyPair,
   *   sourceAmount: Money,
   *   expectedRate: number,
   *   executedRate: number,
   * }} params
   * @returns {SlippageEvaluation}
   */
  evaluate({ pair, sourceAmount, expectedRate, executedRate }) {
    if (!(pair instanceof CurrencyPair)) {
      throw new InvalidMoneyError('`pair` debe ser una instancia válida de CurrencyPair.');
    }
    if (!(sourceAmount instanceof Money) || !sourceAmount.isPositive()) {
      throw new InvalidMoneyError('`sourceAmount` debe ser una instancia positiva de Money.');
    }
    if (sourceAmount.currency !== pair.base) {
      throw new CurrencyMismatchError(pair.base, sourceAmount.currency);
    }

    const slippageBps = SlippagePolicy.calculateSlippageBps(expectedRate, executedRate);
    const isAdverse = slippageBps > 0;

    const expectedOutput = sourceAmount.convertWithRate(expectedRate, pair.quote);
    const executedOutput = sourceAmount.convertWithRate(executedRate, pair.quote);
    // Positivo = ganancia sobre lo esperado; Negativo = pérdida por slippage adverso
    const varianceAmount = executedOutput.subtract(expectedOutput);

    /** @type {SlippageVerdict} */
    let verdict;
    /** @type {Money} */
    let hedgeBuffer = Money.zero(pair.quote);

    if (slippageBps > this.maxSlippageBps) {
      verdict = 'REJECTED';
    } else if (slippageBps > this.autoHedgeThresholdBps) {
      verdict = 'APPROVED_WITH_HEDGE';
      // El buffer cubre exactamente la brecha adversa real en divisa destino
      hedgeBuffer = varianceAmount.isNegative() ? varianceAmount.abs() : Money.zero(pair.quote);
    } else {
      verdict = 'APPROVED';
    }

    return Object.freeze({
      pair: pair.symbol,
      verdict,
      slippageBps,
      isAdverse,
      expectedRate,
      executedRate,
      expectedOutput,
      executedOutput,
      varianceAmount,
      hedgeBuffer,
      maxAllowedBps: this.maxSlippageBps,
      autoHedgeThresholdBps: this.autoHedgeThresholdBps,
    });
  }

  /**
   * Evalúa el slippage y lanza `ExcessiveSlippageError` si el veredicto es `REJECTED`.
   *
   * @param {{
   *   pair: CurrencyPair,
   *   sourceAmount: Money,
   *   expectedRate: number,
   *   executedRate: number,
   * }} params
   * @returns {SlippageEvaluation}
   */
  assertWithinLimits(params) {
    const evaluation = this.evaluate(params);
    if (evaluation.verdict === 'REJECTED') {
      throw new ExcessiveSlippageError({
        slippageBps: evaluation.slippageBps,
        maxAllowedBps: this.maxSlippageBps,
        expectedRate: evaluation.expectedRate,
        executedRate: evaluation.executedRate,
        pair: evaluation.pair,
      });
    }
    return evaluation;
  }
}
