/**
 * @fileoverview Adaptador de Persistencia Transaccional sobre SQLite nativo (`node:sqlite`).
 *
 * NOTA PEDAGÓGICA DE ARQUITECTURA:
 * Desde Node.js 22+, `node:sqlite` provee acceso embebido de alto rendimiento a SQLite
 * sin dependencias nativas frágiles (`node-gyp` / `better-sqlite3`).
 *
 * Decisiones de grado producción aplicadas aquí:
 * 1. **Modo WAL (`PRAGMA journal_mode = WAL`)**: permite lectores concurrentes mientras
 *    un escritor confirma transacciones, evitando bloqueos `SQLITE_BUSY`.
 * 2. **Índice UNIQUE sobre `idempotency_key`**: garantía de integridad a nivel de base
 *    de datos (última línea de defensa contra duplicación financiera).
 * 3. **Almacenamiento exacto de `BigInt` como `TEXT`**: SQLite `INTEGER` es signed 64-bit;
 *    guardar `minor_units` como `TEXT` garantiza cero truncamiento incluso en divisas con
 *    alta escala (USDC/USDT/hyper-inflación) y mantiene compatibilidad total con `BigInt`.
 */

import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { LiquidityPool, Money, Transaction } from '../../domain/index.js';

/**
 * @typedef {import('node:sqlite').DatabaseSync} DatabaseSyncInstance
 * @typedef {typeof import('node:sqlite').DatabaseSync} DatabaseSyncConstructor
 * @typedef {import('../../application/ports/index.js').DeadLetterEntry} DeadLetterEntry
 */

/**
 * Adaptador SQLite que implementa los tres puertos de persistencia y `UnitOfWorkPort` del motor.
 */
export class SqliteLedgerStore {
  /** @type {DatabaseSyncInstance} */
  #db;

  /** @type {boolean} */
  #closed = false;

  /** @type {Map<string, Promise<void>>} */
  #currencyLocks = new Map();

  /** @type {Promise<void>} */
  #txQueue = Promise.resolve();

  /**
   * @param {string} dbPath - Ruta al archivo `.db` o `':memory:'`.
   * @param {DatabaseSyncConstructor} [DatabaseSyncCtor]
   */
  constructor(dbPath, DatabaseSyncCtor) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }

    const Ctor =
      DatabaseSyncCtor ??
      /** @type {{ DatabaseSync: DatabaseSyncConstructor }} */ (
        createRequire(import.meta.url)('node:sqlite')
      ).DatabaseSync;

    this.#db = new Ctor(dbPath);
    this.#initializeSchema();
  }

  /**
   * Abre el almacén cargando `node:sqlite` dinámicamente para permitir fallback
   * a `JsonLedgerStore` en entornos donde `node:sqlite` no exista.
   *
   * @param {string} dbPath
   * @param {() => Promise<{ DatabaseSync: DatabaseSyncConstructor }>} [sqliteLoader]
   * @returns {Promise<SqliteLedgerStore>}
   */
  static async open(dbPath, sqliteLoader = () => import('node:sqlite')) {
    const { DatabaseSync } = await sqliteLoader();
    return new SqliteLedgerStore(dbPath, DatabaseSync);
  }

  /**
   * Ejecuta `fn` dentro de una transacción SQLite atómica (`BEGIN IMMEDIATE ... COMMIT / ROLLBACK`),
   * serializando transacciones concurrentes sobre la conexión para evitar anidamiento inválido.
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
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = await fn();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.#db.exec('ROLLBACK');
      } catch {
        // Ignoramos errores secundarios si SQLite ya revirtió automáticamente
      }
      throw error;
    } finally {
      release();
    }
  }

  #initializeSchema() {
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS transactions (
        id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        pair TEXT NOT NULL,
        status TEXT NOT NULL,
        snapshot_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_transactions_status
        ON transactions(status);

      CREATE INDEX IF NOT EXISTS idx_transactions_created_at
        ON transactions(created_at DESC);

      CREATE TABLE IF NOT EXISTS liquidity_pools (
        currency TEXT PRIMARY KEY,
        id TEXT NOT NULL,
        available_minor_units TEXT NOT NULL,
        reserved_minor_units TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS dead_letter_queue (
        id TEXT PRIMARY KEY,
        transaction_id TEXT,
        idempotency_key TEXT NOT NULL,
        correlation_id TEXT NOT NULL,
        status TEXT NOT NULL,
        entry_json TEXT NOT NULL,
        failed_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_dlq_status
        ON dead_letter_queue(status, failed_at DESC);
    `);
  }

  /**
   * @returns {import('../../application/ports/index.js').TransactionRepositoryPort}
   */
  get transactionRepository() {
    return {
      findById: async (id) => {
        const row = /** @type {{ snapshot_json: string } | undefined} */ (
          this.#db.prepare('SELECT snapshot_json FROM transactions WHERE id = ?').get(id)
        );
        return row ? Transaction.rehydrate(JSON.parse(row.snapshot_json)) : null;
      },
      findByIdempotencyKey: async (key) => {
        const row = /** @type {{ snapshot_json: string } | undefined} */ (
          this.#db
            .prepare('SELECT snapshot_json FROM transactions WHERE idempotency_key = ?')
            .get(key)
        );
        return row ? Transaction.rehydrate(JSON.parse(row.snapshot_json)) : null;
      },
      save: async (tx) => {
        const snapshot = tx.toJSON();
        const stmt = this.#db.prepare(`
          INSERT INTO transactions (id, idempotency_key, pair, status, snapshot_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            status = excluded.status,
            snapshot_json = excluded.snapshot_json,
            updated_at = excluded.updated_at
        `);
        stmt.run(
          tx.id,
          tx.idempotencyKey.value,
          tx.pair.symbol,
          tx.status,
          JSON.stringify(snapshot),
          tx.createdAt,
          tx.updatedAt,
        );
      },
      listAll: async (filter = {}) => {
        /** @type {Array<{ snapshot_json: string }>} */
        let rows;
        if (filter.status && typeof filter.limit === 'number' && filter.limit > 0) {
          rows = /** @type {Array<{ snapshot_json: string }>} */ (
            this.#db
              .prepare(
                'SELECT snapshot_json FROM transactions WHERE status = ? ORDER BY created_at DESC LIMIT ?',
              )
              .all(filter.status, filter.limit)
          );
        } else if (filter.status) {
          rows = /** @type {Array<{ snapshot_json: string }>} */ (
            this.#db
              .prepare('SELECT snapshot_json FROM transactions WHERE status = ? ORDER BY created_at DESC')
              .all(filter.status)
          );
        } else if (typeof filter.limit === 'number' && filter.limit > 0) {
          rows = /** @type {Array<{ snapshot_json: string }>} */ (
            this.#db
              .prepare('SELECT snapshot_json FROM transactions ORDER BY created_at DESC LIMIT ?')
              .all(filter.limit)
          );
        } else {
          rows = /** @type {Array<{ snapshot_json: string }>} */ (
            this.#db
              .prepare('SELECT snapshot_json FROM transactions ORDER BY created_at DESC')
              .all()
          );
        }
        return rows.map((r) => Transaction.rehydrate(JSON.parse(r.snapshot_json)));
      },
    };
  }

  /**
   * @returns {import('../../application/ports/index.js').LiquidityPoolRepositoryPort}
   */
  get liquidityPoolRepository() {
    const hydratePool = (
      /** @type {{ id: string, currency: string, available_minor_units: string, reserved_minor_units: string, updated_at: string }} */ row,
    ) =>
      new LiquidityPool({
        id: row.id,
        available: Money.fromMinorUnits(BigInt(row.available_minor_units), row.currency),
        reserved: Money.fromMinorUnits(BigInt(row.reserved_minor_units), row.currency),
        updatedAt: row.updated_at,
      });

    return {
      findByCurrency: async (currency) => {
        const row = /** @type {{ id: string, currency: string, available_minor_units: string, reserved_minor_units: string, updated_at: string } | undefined} */ (
          this.#db
            .prepare(
              'SELECT id, currency, available_minor_units, reserved_minor_units, updated_at FROM liquidity_pools WHERE currency = ?',
            )
            .get(currency.toUpperCase())
        );
        return row ? hydratePool(row) : null;
      },
      save: async (pool) => {
        this.#db
          .prepare(
            `
            INSERT INTO liquidity_pools (currency, id, available_minor_units, reserved_minor_units, updated_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(currency) DO UPDATE SET
              available_minor_units = excluded.available_minor_units,
              reserved_minor_units = excluded.reserved_minor_units,
              updated_at = excluded.updated_at
          `,
          )
          .run(
            pool.currency,
            pool.id,
            pool.available.minorUnits.toString(),
            pool.reserved.minorUnits.toString(),
            pool.updatedAt,
          );
      },
      listAll: async () => {
        const rows = /** @type {Array<{ id: string, currency: string, available_minor_units: string, reserved_minor_units: string, updated_at: string }>} */ (
          this.#db
            .prepare(
              'SELECT id, currency, available_minor_units, reserved_minor_units, updated_at FROM liquidity_pools ORDER BY currency ASC',
            )
            .all()
        );
        return rows.map(hydratePool);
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
          const row = /** @type {{ id: string, currency: string, available_minor_units: string, reserved_minor_units: string, updated_at: string } | undefined} */ (
            this.#db
              .prepare(
                'SELECT id, currency, available_minor_units, reserved_minor_units, updated_at FROM liquidity_pools WHERE currency = ?',
              )
              .get(normalized)
          );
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
        this.#db
          .prepare(
            `
            INSERT OR REPLACE INTO dead_letter_queue
              (id, transaction_id, idempotency_key, correlation_id, status, entry_json, failed_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `,
          )
          .run(
            entry.id,
            entry.transactionId,
            entry.idempotencyKey,
            entry.correlationId,
            entry.status,
            JSON.stringify(entry),
            entry.failedAt,
          );
      },
      listPending: async () => {
        const rows = /** @type {Array<{ entry_json: string }>} */ (
          this.#db
            .prepare(
              "SELECT entry_json FROM dead_letter_queue WHERE status = 'PENDING' ORDER BY failed_at DESC",
            )
            .all()
        );
        return rows.map((r) => /** @type {DeadLetterEntry} */ (JSON.parse(r.entry_json)));
      },
      findById: async (id) => {
        const row = /** @type {{ entry_json: string } | undefined} */ (
          this.#db.prepare('SELECT entry_json FROM dead_letter_queue WHERE id = ?').get(id)
        );
        return row ? /** @type {DeadLetterEntry} */ (JSON.parse(row.entry_json)) : null;
      },
      markReprocessed: async (id) => {
        const existing = await this.deadLetterQueue.findById(id);
        if (!existing) return;
        const updated = Object.freeze({
          ...existing,
          status: 'REPROCESSED',
          attempts: existing.attempts + 1,
        });
        this.#db
          .prepare('UPDATE dead_letter_queue SET status = ?, entry_json = ? WHERE id = ?')
          .run('REPROCESSED', JSON.stringify(updated), id);
      },
      recordReplayFailure: async (id, update) => {
        const existing = await this.deadLetterQueue.findById(id);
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
        this.#db
          .prepare(
            `
            UPDATE dead_letter_queue
            SET transaction_id = ?, correlation_id = ?, status = ?, entry_json = ?, failed_at = ?
            WHERE id = ?
          `,
          )
          .run(
            updated.transactionId,
            updated.correlationId,
            updated.status,
            JSON.stringify(updated),
            updated.failedAt,
            id,
          );
        return updated;
      },
    };
  }

  /**
   * Cierra ordenadamente el handle de SQLite (invocado durante Graceful Shutdown).
   */
  async close() {
    if (!this.#closed) {
      this.#closed = true;
      this.#db.close();
    }
  }
}
