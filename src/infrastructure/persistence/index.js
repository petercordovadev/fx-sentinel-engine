/**
 * @fileoverview Factoría de almacenamiento con fallback automático SQLite -> JSON Atómico.
 */

import { JsonLedgerStore } from './JsonLedgerStore.js';

export { AtomicFileStore } from './AtomicFileStore.js';
export { JsonLedgerStore } from './JsonLedgerStore.js';
export { SqliteLedgerStore } from './SqliteLedgerStore.js';

/**
 * Crea el adaptador de persistencia preferido (`sqlite` por defecto) cargando `node:sqlite`
 * de forma dinámica, con degradación automática al almacén JSON atómico en disco si
 * `driver === 'json'` o si SQLite no está disponible o falla al abrir.
 *
 * @param {{
 *   driver?: 'sqlite' | 'json',
 *   dbPath?: string,
 *   jsonFallbackPath?: string,
 *   logger?: import('../../application/ports/index.js').LoggerPort,
 *   sqliteLoader?: () => Promise<{ DatabaseSync: typeof import('node:sqlite').DatabaseSync }>,
 * }} [options={}]
 * @returns {Promise<{ driver: 'sqlite' | 'json', store: import('./SqliteLedgerStore.js').SqliteLedgerStore | JsonLedgerStore }>}
 */
export async function createLedgerStore({
  driver = 'sqlite',
  dbPath = './data/fx-sentinel.db',
  jsonFallbackPath = './data/fx-sentinel.json',
  logger,
  sqliteLoader,
} = {}) {
  if (driver === 'json') {
    return { driver: 'json', store: new JsonLedgerStore(jsonFallbackPath) };
  }

  try {
    const { SqliteLedgerStore } = await import('./SqliteLedgerStore.js');
    const store = await SqliteLedgerStore.open(dbPath, sqliteLoader);
    return { driver: 'sqlite', store };
  } catch (error) {
    logger?.warn('SQLite no disponible; activando fallback atómico en disco (JsonLedgerStore)', {
      dbPath,
      jsonFallbackPath,
      error: error instanceof Error ? error.message : String(error),
    });
    return { driver: 'json', store: new JsonLedgerStore(jsonFallbackPath) };
  }
}
