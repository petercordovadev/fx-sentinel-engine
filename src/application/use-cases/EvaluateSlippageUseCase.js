/**
 * @fileoverview Caso de Uso `EvaluateSlippageUseCase`.
 *
 * NOTA PEDAGÓGICA DE ARQUITECTURA:
 * Este caso de uso expone la simulación y evaluación pre-liquidación de volatilidad
 * cambiaria (útil para endpoints de cotización, CLI de auditoría o pre-checks).
 * Orquesta los Value Objects del dominio, consulta opcionalmente la tasa en vivo
 * mediante el puerto `FxRateProviderPort` y delega el cálculo puro a `SlippagePolicy`.
 */

import { CurrencyPair, Money, SlippagePolicy } from '../../domain/index.js';

/**
 * @typedef {import('../ports/index.js').FxRateProviderPort} FxRateProviderPort
 * @typedef {import('../ports/index.js').LoggerPort} LoggerPort
 * @typedef {import('../../domain/services/SlippagePolicy.js').SlippageEvaluation} SlippageEvaluation
 */

/**
 * @typedef {{
 *   pair: string,
 *   amount: string | number,
 *   expectedRate: number,
 *   executedRate?: number,
 *   signal?: AbortSignal,
 * }} EvaluateSlippageCommand
 */

/**
 * Caso de uso para evaluar el slippage cambiario de una operación propuesta.
 */
export class EvaluateSlippageUseCase {
  /** @type {SlippagePolicy} */
  #slippagePolicy;

  /** @type {FxRateProviderPort | undefined} */
  #fxRateProvider;

  /** @type {LoggerPort | undefined} */
  #logger;

  /**
   * @param {{
   *   slippagePolicy?: SlippagePolicy,
   *   fxRateProvider?: FxRateProviderPort,
   *   logger?: LoggerPort,
   * }} [deps={}]
   */
  constructor({ slippagePolicy = new SlippagePolicy(), fxRateProvider, logger } = {}) {
    this.#slippagePolicy = slippagePolicy;
    this.#fxRateProvider = fxRateProvider;
    this.#logger = logger;
  }

  /**
   * Evalúa el slippage contra una tasa explícita o consultando la cotización en vivo.
   *
   * @param {EvaluateSlippageCommand} command
   * @returns {Promise<{ evaluation: SlippageEvaluation, rateSource: string }>}
   */
  async execute(command) {
    const pair = CurrencyPair.fromString(command.pair);
    const sourceAmount = Money.fromDecimal(command.amount, pair.base);

    /** @type {number} */
    let executedRate;
    /** @type {string} */
    let rateSource;

    if (typeof command.executedRate === 'number') {
      executedRate = command.executedRate;
      rateSource = 'explicit-input';
    } else {
      if (!this.#fxRateProvider) {
        throw new Error(
          'EvaluateSlippageUseCase requiere `executedRate` o un `fxRateProvider` configurado.',
        );
      }
      const quote = await this.#fxRateProvider.getLiveRate(pair, { signal: command.signal });
      executedRate = quote.rate;
      rateSource = quote.source;
    }

    const evaluation = this.#slippagePolicy.evaluate({
      pair,
      sourceAmount,
      expectedRate: command.expectedRate,
      executedRate,
    });

    this.#logger?.info('Evaluación de slippage completada', {
      pair: pair.symbol,
      verdict: evaluation.verdict,
      slippageBps: evaluation.slippageBps,
      rateSource,
      hedgeBuffer: evaluation.hedgeBuffer.toString(),
    });

    return { evaluation, rateSource };
  }
}
