/**
 * @fileoverview Adaptador de Proveedor de Tasas FX (`FxRateProviderPort`).
 * Soporta consulta a un endpoint HTTP externo (`FX_API_URL`) o mesa simulada determinista.
 */

import { ResilientHttpClient } from './ResilientHttpClient.js';
import { TransientInfrastructureError } from '../resilience/ResilienceErrors.js';

/**
 * @typedef {import('../../application/ports/index.js').FxRateProviderPort} FxRateProviderPort
 * @typedef {import('../../application/ports/index.js').FxQuote} FxQuote
 * @typedef {import('../../domain/index.js').CurrencyPair} CurrencyPair
 */

/** @type {Readonly<Record<string, number>>} */
const DEFAULT_REFERENCE_RATES = Object.freeze({
  'USD/EUR': 0.92,
  'EUR/USD': 1.087,
  'USD/GBP': 0.785,
  'USD/JPY': 154.25,
  'USD/VES': 46.5,
  'USD/MXN': 19.8,
  'USD/COP': 4350.0,
  'EUR/GBP': 0.853,
});

/**
 * Proveedor de tasas cambiarias en vivo con soporte HTTP y modo local determinista.
 * @implements {FxRateProviderPort}
 */
export class FxRateAdapter {
  /** @type {string | undefined} */
  #apiUrl;

  /** @type {Record<string, number>} */
  #rates;

  /** @type {number} */
  #simulatedJitterBps;

  /** @type {ResilientHttpClient} */
  #http;

  /**
   * @param {{
   *   apiUrl?: string,
   *   referenceRates?: Record<string, number>,
   *   simulatedJitterBps?: number,
   *   httpClient?: ResilientHttpClient,
   * }} [options={}]
   */
  constructor({ apiUrl, referenceRates = {}, simulatedJitterBps = 0, httpClient } = {}) {
    this.#apiUrl = apiUrl;
    this.#rates = { ...DEFAULT_REFERENCE_RATES, ...referenceRates };
    this.#simulatedJitterBps = simulatedJitterBps;
    this.#http = httpClient ?? new ResilientHttpClient({ defaultTimeoutMs: 4_000 });
  }

  /**
   * @param {CurrencyPair} pair
   * @param {{ signal?: AbortSignal }} [options={}]
   * @returns {Promise<FxQuote>}
   */
  async getLiveRate(pair, { signal } = {}) {
    if (this.#apiUrl) {
      const url = `${this.#apiUrl.replace(/\/$/, '')}/rates?base=${encodeURIComponent(pair.base)}&quote=${encodeURIComponent(pair.quote)}`;
      /** @type {{ rate?: number, source?: string }} */
      const data = await this.#http.requestJson(url, { signal });
      if (typeof data.rate !== 'number' || !Number.isFinite(data.rate) || data.rate <= 0) {
        throw new TransientInfrastructureError(`Tasa FX inválida recibida para ${pair.symbol}.`, {
          details: { pair: pair.symbol, data },
        });
      }
      return Object.freeze({
        pair: pair.symbol,
        rate: data.rate,
        source: data.source ?? 'external-fx-http',
        quotedAt: new Date().toISOString(),
      });
    }

    const baseRate = this.#resolveSimulatedRate(pair);
    if (baseRate === null) {
      throw new TransientInfrastructureError(`Par FX sin cotización disponible: ${pair.symbol}.`, {
        details: { pair: pair.symbol },
      });
    }

    let effectiveRate = baseRate;
    if (this.#simulatedJitterBps > 0) {
      const randomBps = (Math.random() * 2 - 1) * this.#simulatedJitterBps;
      effectiveRate = Number((baseRate * (1 + randomBps / 10_000)).toFixed(6));
    }

    return Object.freeze({
      pair: pair.symbol,
      rate: effectiveRate,
      source: 'simulated-fx-desk',
      quotedAt: new Date().toISOString(),
    });
  }

  /**
   * @param {CurrencyPair} pair
   * @returns {number | null}
   */
  #resolveSimulatedRate(pair) {
    if (typeof this.#rates[pair.symbol] === 'number') {
      return this.#rates[pair.symbol];
    }
    const inverseSymbol = pair.inverse().symbol;
    if (typeof this.#rates[inverseSymbol] === 'number') {
      return Number((1 / this.#rates[inverseSymbol]).toFixed(6));
    }
    return null;
  }
}
