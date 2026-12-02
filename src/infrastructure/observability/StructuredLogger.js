/**
 * @fileoverview Logger estructurado en formato JSON con inyección automática de `correlationId`.
 *
 * NOTA PEDAGÓGICA DE ARQUITECTURA:
 * En producción, `console.log("Error en tx " + id)` rompe la ingestión en sistemas
 * de observabilidad (ELK, Loki, Datadog) porque no se puede indexar ni consultar por campos.
 * Este logger emite **JSON Lines (NDJSON)**:
 * - Inyecta automáticamente `correlationId` desde `AsyncLocalStorage`.
 * - Serializa `BigInt` y objetos `Error` (incluyendo `DomainError.code` y `details`)
 *   de forma segura sin lanzar excepciones durante el logging.
 * - Permite inyectar un `sink` personalizado para auditar logs en tests sin ensuciar stdout.
 */

import { DomainError } from '../../domain/index.js';
import { getCorrelationContext } from './CorrelationContext.js';

/** @typedef {'debug' | 'info' | 'warn' | 'error'} LogLevel */

/** @type {Readonly<Record<LogLevel, number>>} */
const LEVEL_WEIGHTS = Object.freeze({
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
});

/**
 * Crea un replacer seguro para `JSON.stringify` (`BigInt`, `Error`, referencias circulares).
 * @returns {(key: string, value: unknown) => unknown}
 */
function createSafeJsonReplacer() {
  const seen = new WeakSet();
  return function safeJsonReplacer(_key, value) {
    if (typeof value === 'bigint') {
      return value.toString();
    }
    if (value instanceof DomainError) {
      return {
        ...value.toJSON(),
        stack: value.stack,
      };
    }
    if (value instanceof Error) {
      return {
        name: value.name,
        message: value.message,
        stack: value.stack,
      };
    }
    if (typeof value === 'object' && value !== null) {
      if (seen.has(value)) {
        return '[Circular]';
      }
      seen.add(value);
    }
    return value;
  };
}

/**
 * Logger JSON estructurado de cero dependencias.
 */
export class StructuredLogger {
  /** @readonly @type {string} */
  service;

  /** @readonly @type {LogLevel} */
  minLevel;

  /** @type {(line: string, level: LogLevel) => void} */
  #sink;

  /**
   * @param {{
   *   service?: string,
   *   minLevel?: LogLevel,
   *   sink?: (line: string, level: LogLevel) => void,
   * }} [options={}]
   */
  constructor({ service = 'fx-sentinel-engine', minLevel = 'info', sink } = {}) {
    this.service = service;
    this.minLevel = minLevel;
    this.#sink =
      sink ??
      ((line, level) => {
        const stream = level === 'error' || level === 'warn' ? process.stderr : process.stdout;
        stream.write(`${line}\n`);
      });
  }

  /**
   * @param {LogLevel} level
   * @param {string} message
   * @param {Record<string, unknown>} [fields={}]
   */
  #emit(level, message, fields = {}) {
    if (LEVEL_WEIGHTS[level] < LEVEL_WEIGHTS[this.minLevel]) {
      return;
    }

    const ctx = getCorrelationContext();
    const record = {
      timestamp: new Date().toISOString(),
      level,
      service: this.service,
      correlationId: ctx?.correlationId ?? 'no-correlation',
      ...(ctx?.operation ? { operation: ctx.operation } : {}),
      message,
      ...fields,
    };

    try {
      this.#sink(JSON.stringify(record, createSafeJsonReplacer()), level);
    } catch {
      this.#sink(
        JSON.stringify({
          timestamp: record.timestamp,
          level,
          service: this.service,
          correlationId: record.correlationId,
          message,
          serializationError: true,
        }),
        level,
      );
    }
  }

  /**
   * @param {string} message
   * @param {Record<string, unknown>} [fields]
   */
  debug(message, fields) {
    this.#emit('debug', message, fields);
  }

  /**
   * @param {string} message
   * @param {Record<string, unknown>} [fields]
   */
  info(message, fields) {
    this.#emit('info', message, fields);
  }

  /**
   * @param {string} message
   * @param {Record<string, unknown>} [fields]
   */
  warn(message, fields) {
    this.#emit('warn', message, fields);
  }

  /**
   * @param {string} message
   * @param {Record<string, unknown>} [fields]
   */
  error(message, fields) {
    this.#emit('error', message, fields);
  }
}
