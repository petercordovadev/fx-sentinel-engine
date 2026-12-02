/**
 * @fileoverview Adaptador de Persistencia en Disco Atómico (Fallback JSON).
 *
 * NOTA PEDAGÓGICA DE ARQUITECTURA:
 * Implementa exactamente los mismos 3 puertos que el adaptador SQLite
 * (`TransactionRepositoryPort`, `LiquidityPoolRepositoryPort`, `DeadLetterQueuePort`),
 * demostrando el poder de la Arquitectura Hexagonal: la capa de Aplicación no sabe ni
 * le importa si los datos viven en SQLite, PostgreSQL o archivos atómicos en disco.
 */

import { LiquidityPool, Money, Transaction } from '../../domain/index.js';
import { AtomicFileStore } from './AtomicFileStore.js';

/**
 * @typedef {import('../../application/ports/index.js').DeadLetterEntry} DeadLetterEntry
 * @typedef {ReturnType<Transaction['toJSON']>} TransactionSnapshot
 * @typedef {{
 *   transactions: Record<string, TransactionSnapshot>,
 *   idempotencyIndex: Record<string, string>,
 *   pools: Record<string, { id: string, currency: string, availableMinorUnits: string, reservedMinorUnits: string, updatedAt: string }>,
 *   dlq: Record<string, DeadLetterEntry>,
 * }} JsonStoreSchema
 */

/**
 * @returns {JsonStoreSchema}
 */
function createEmptyState() {
  return {
    transactions: {},
    idempotencyIndex: {},
    pools: {},
    dlq: {},
  };
}

/**
 * Repositorio unificado respaldado por archivo JSON atómico con bloqueos por divisa.
 */
export class JsonLedgerStore {
  /** @type {AtomicFileStore} */
  #store;

  /** @type {JsonStoreSchema | null} */
  #cache = null;

  /** @type {Promise<JsonStoreSchema> | null} */
  #loadPromise = null;

  /** @type {Map<string, Promise<void>>} */
  #currencyLocks = new Map();

  /** @type {Promise<void>} */
  #txQueue = Promise.resolve();

  /** @type {boolean} */
  #inTransaction = false;

  /**
   * @param {string} filePath
   */
  constructor(filePath) {
    this.#store = new AtomicFileStore(filePath);
  }

  /**
   * Ejecuta `fn` atómicamente sobre el estado JSON en memoria con un único volcado atómico
   * en disco al confirmar; ante cualquier error revierte `#cache` al snapshot previo.
   *
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async withTransaction(fn) {
    const prev = this.#txQueue;
    /** @type {() => void} */
    let release = () => {};
    const next = new Promise((resolve) => {
      release = () => resolve(undefined);
    });
    this.#txQueue = prev.then(() => next);

    await prev;
    const state = await this.#load();
    const snapshot = structuredClone(state);
    this.#inTransaction = true;
    try {
      const result = await fn();
      await this.#flush();
      return result;
    } catch (error) {
      this.#cache = snapshot;
      throw error;
    } finally {
      this.#inTransaction = false;
      release();
    }
  }

  /** @returns {Promise<JsonStoreSchema>} */
  async #load() {
    if (this.#cache) {
      return this.#cache;
    }
    if (!this.#loadPromise) {
      this.#loadPromise = this.#store
        .read(createEmptyState())
        .then((data) => {
          this.#cache = data;
          return data;
        })
        .finally(() => {
          this.#loadPromise = null;
        });
    }
    return this.#loadPromise;
  }

  async #flush() {
    if (this.#cache) {
      await this.#store.write(this.#cache);
    }
  }

  async #flushIfNotInTransaction() {
    if (!this.#inTransaction) {
      await this.#flush();
    }
  }

  /**
   * @returns {import('../../application/ports/index.js').TransactionRepositoryPort}
   */
  get transactionRepository() {
    return {
      findById: async (id) => {
        const state = await this.#load();
        const snap = state.transactions[id];
        return snap ? Transaction.rehydrate(snap) : null;
      },
      findByIdempotencyKey: async (key) => {
        const state = await this.#load();
        const id = state.idempotencyIndex[key];
        if (!id) return null;
        const snap = state.transactions[id];
        return snap ? Transaction.rehydrate(snap) : null;
      },
      save: async (tx) => {
        const state = await this.#load();
        const snap = tx.toJSON();
        state.transactions[tx.id] = snap;
        state.idempotencyIndex[tx.idempotencyKey.value] = tx.id;
        await this.#flushIfNotInTransaction();
      },
      listAll: async (filter = {}) => {
        const state = await this.#load();
        let items = Object.values(state.transactions)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
          .map((snap) => Transaction.rehydrate(snap));

        if (filter.status) {
          items = items.filter((tx) => tx.status === filter.status);
        }
        if (typeof filter.limit === 'number' && filter.limit > 0) {
          items = items.slice(0, filter.limit);
        }
        return items;
      },
    };
  }

  /**
   * @returns {import('../../application/ports/index.js').LiquidityPoolRepositoryPort}
   */
  get liquidityPoolRepository() {
    const hydratePool = (
      /** @type {JsonStoreSchema['pools'][string]} */ row,
    ) =>
      new LiquidityPool({
        id: row.id,
        available: Money.fromMinorUnits(BigInt(row.availableMinorUnits), row.currency),
        reserved: Money.fromMinorUnits(BigInt(row.reservedMinorUnits), row.currency),
        updatedAt: row.updatedAt,
      });

    return {
      findByCurrency: async (currency) => {
        const state = await this.#load();
        const row = state.pools[currency.toUpperCase()];
        return row ? hydratePool(row) : null;
      },
      save: async (pool) => {
        const state = await this.#load();
        state.pools[pool.currency] = {
          id: pool.id,
          currency: pool.currency,
          availableMinorUnits: pool.available.minorUnits.toString(),
          reservedMinorUnits: pool.reserved.minorUnits.toString(),
          updatedAt: pool.updatedAt,
        };
        await this.#flushIfNotInTransaction();
      },
      listAll: async () => {
        const state = await this.#load();
        return Object.values(state.pools).map(hydratePool);
      },
      runInLock: async (currency, operation) => {
        const normalized = currency.toUpperCase();
        const prev = this.#currencyLocks.get(normalized) ?? Promise.resolve();
        /** @type {() => void} */
        let release = () => {};
        const next = new Promise((resolve) => {
          release = () => resolve(undefined);
        });
        this.#currencyLocks.set(normalized, prev.then(() => next));

        await prev;
        try {
          const state = await this.#load();
          const row = state.pools[normalized];
          const pool = row ? hydratePool(row) : null;
          return await operation(pool);
        } finally {
          release();
        }
      },
    };
  }

  /**
   * @returns {import('../../application/ports/index.js').DeadLetterQueuePort}
   */
  get deadLetterQueue() {
    return {
      enqueue: async (entry) => {
        const state = await this.#load();
        state.dlq[entry.id] = entry;
        await this.#flushIfNotInTransaction();
      },
      listPending: async () => {
        const state = await this.#load();
        return Object.values(state.dlq)
          .filter((e) => e.status === 'PENDING')
          .sort((a, b) => b.failedAt.localeCompare(a.failedAt));
      },
      findById: async (id) => {
        const state = await this.#load();
        return state.dlq[id] ?? null;
      },
      markReprocessed: async (id) => {
        const state = await this.#load();
        const existing = state.dlq[id];
        if (existing) {
          state.dlq[id] = Object.freeze({
            ...existing,
            status: 'REPROCESSED',
            attempts: existing.attempts + 1,
          });
          await this.#flushIfNotInTransaction();
        }
      },
      recordReplayFailure: async (id, update) => {
        const state = await this.#load();
        const existing = state.dlq[id];
        if (!existing) return null;
        /** @type {DeadLetterEntry} */
        const updated = Object.freeze({
          ...existing,
          transactionId: update.transactionId,
          correlationId: update.correlationId,
          errorName: update.errorName,
          errorCode: update.errorCode,
          errorMessage: update.errorMessage,
          stack: update.stack,
          failedAt: update.failedAt,
          status: 'PENDING',
          attempts: existing.attempts + 1,
        });
        state.dlq[id] = updated;
        await this.#flushIfNotInTransaction();
        return updated;
      },
    };
  }

  /**
   * Cierre limpio (interfaz simétrica con `SqliteLedgerStore`).
   */
  async close() {
    await this.#flush();
  }
}
