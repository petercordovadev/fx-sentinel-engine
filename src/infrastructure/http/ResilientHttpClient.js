/**
 * @fileoverview Cliente HTTP nativo resiliente sobre `fetch` con timeout estricto
 * y propagación automática de `X-Correlation-Id`.
 *
 * NOTA PEDAGÓGICA DE ARQUITECTURA:
 * En Node.js, llamar a `fetch(url)` sin timeout es un fallo clásico de producción:
 * si un servidor externo acepta la conexión TCP pero nunca responde (*half-open socket*),
 * la promesa cuelga indefinidamente agotando workers y memoria.
 *
 * Este cliente:
 * 1. Combina el `AbortSignal` externo (ej. Graceful Shutdown) con `AbortSignal.timeout(timeoutMs)`
 *    mediante `AbortSignal.any()`.
 * 2. Propaga `X-Correlation-Id` desde `AsyncLocalStorage` para trazabilidad distribuida.
 * 3. Clasifica HTTP `429` y `5xx` como `TransientInfrastructureError` (reintentable por
 *    `RetryPolicy`) y `4xx` de cliente como `ResilienceError` no reintentable.
 */

import { getCorrelationId } from '../observability/CorrelationContext.js';
import { ResilienceError, TransientInfrastructureError } from '../resilience/ResilienceErrors.js';

/**
 * Cliente HTTP ligero con timeouts obligatorios y clasificación semántica de errores.
 */
export class ResilientHttpClient {
  /** @readonly @type {number} */
  defaultTimeoutMs;

  /** @type {typeof fetch} */
  #fetchFn;

  /**
   * @param {{
   *   defaultTimeoutMs?: number,
   *   fetchFn?: typeof fetch,
   * }} [options={}]
   */
  constructor({ defaultTimeoutMs = 5_000, fetchFn = globalThis.fetch } = {}) {
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.#fetchFn = fetchFn;
  }

  /**
   * Ejecuta una petición HTTP esperando respuesta JSON.
   *
   * @template T
   * @param {string} url
   * @param {{
   *   method?: 'GET' | 'POST' | 'PUT',
   *   headers?: Record<string, string>,
   *   body?: unknown,
   *   timeoutMs?: number,
   *   signal?: AbortSignal,
   * }} [options={}]
   * @returns {Promise<T>}
   */
  async requestJson(url, { method = 'GET', headers = {}, body, timeoutMs, signal } = {}) {
    const effectiveTimeout = timeoutMs ?? this.defaultTimeoutMs;
    const timeoutSignal = AbortSignal.timeout(effectiveTimeout);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

    const correlationId = getCorrelationId();
    /** @type {Record<string, string>} */
    const requestHeaders = {
      Accept: 'application/json',
      'X-Correlation-Id': correlationId,
      ...headers,
    };

    /** @type {string | undefined} */
    let serializedBody;
    if (body !== undefined) {
      requestHeaders['Content-Type'] = requestHeaders['Content-Type'] ?? 'application/json';
      serializedBody = JSON.stringify(body);
    }

    const safeUrl = url.split('?')[0];

    /** @type {Response} */
    let response;
    try {
      response = await this.#fetchFn(url, {
        method,
        headers: requestHeaders,
        body: serializedBody,
        signal: combinedSignal,
      });
    } catch (error) {
      // Si el caller abortó explícitamente (shutdown), respetamos AbortError sin reintentar
      if (signal?.aborted) {
        throw error;
      }
      throw new TransientInfrastructureError(
        `Error de red o timeout (${effectiveTimeout}ms) llamando a ${safeUrl}`,
        { cause: error, details: { url: safeUrl, method, timeoutMs: effectiveTimeout } },
      );
    }

    const rawText = await response.text();

    if (!response.ok) {
      const isRetryableStatus = response.status === 429 || response.status >= 500;
      if (isRetryableStatus) {
        throw new TransientInfrastructureError(
          `Respuesta transitoria HTTP ${response.status} desde ${safeUrl}`,
          { details: { url: safeUrl, status: response.status, bodyPreview: rawText.slice(0, 200) } },
        );
      }

      throw new ResilienceError(
        `Error HTTP ${response.status} no reintentable desde ${safeUrl}`,
        'INFRA_HTTP_CLIENT_ERROR',
        {
          isRetryable: false,
          details: { url: safeUrl, status: response.status, bodyPreview: rawText.slice(0, 200) },
        },
      );
    }

    try {
      return /** @type {T} */ (JSON.parse(rawText));
    } catch (parseError) {
      throw new TransientInfrastructureError(`Respuesta JSON malformada desde ${safeUrl}`, {
        cause: parseError,
        details: { url: safeUrl, bodyPreview: rawText.slice(0, 200) },
      });
    }
  }
}
