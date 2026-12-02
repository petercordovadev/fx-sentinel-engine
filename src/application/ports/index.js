/**
 * @fileoverview Puertos (Interfaces) de la Capa de Aplicación (Arquitectura Hexagonal).
 *
 * NOTA PEDAGÓGICA DE ARQUITECTURA:
 * En Arquitectura Hexagonal (Ports & Adapters), la capa de Aplicación **nunca** importa
 * SQLite, PostgreSQL, `fetch`, ni el SDK de Gemini/Claude directamente. En su lugar,
 * define **Puertos** (contratos JSDoc estrictos verificados por `checkJs`) que los
 * Adaptadores de Infraestructura deben cumplir.
 *
 * Beneficios en producción:
 * - Puedes cambiar de almacenamiento en disco a PostgreSQL o de Gemini a Claude
 *   sin tocar una sola línea de lógica de negocio.
 * - Las pruebas de aplicación y de condiciones de carrera se ejecutan en milisegundos
 *   con dobles de prueba (*fakes*) deterministas, sin red ni bases de datos externas.
 */

/**
 * @typedef {import('../../domain/index.js').Transaction} Transaction
 * @typedef {import('../../domain/index.js').LiquidityPool} LiquidityPool
 * @typedef {import('../../domain/index.js').CurrencyPair} CurrencyPair
 * @typedef {import('../../domain/index.js').RiskAssessment} RiskAssessment
 * @typedef {import('../../domain/index.js').Money} Money
 */

/**
 * Puerto de persistencia para el libro contable inmutable de transacciones.
 * @typedef {{
 *   findById: (id: string) => Promise<Transaction | null>,
 *   findByIdempotencyKey: (idempotencyKey: string) => Promise<Transaction | null>,
 *   save: (transaction: Transaction) => Promise<void>,
 *   listAll: (filter?: { status?: string, limit?: number }) => Promise<Transaction[]>,
 * }} TransactionRepositoryPort
 */

/**
 * Puerto de persistencia y bloqueo atómico por divisa para pools de liquidez.
 * `runInLock` serializa operaciones concurrentes sobre el mismo pool de divisa
 * para evitar condiciones de carrera (TOCTOU / double-spend).
 *
 * @typedef {{
 *   findByCurrency: (currency: string) => Promise<LiquidityPool | null>,
 *   save: (pool: LiquidityPool) => Promise<void>,
 *   listAll: () => Promise<LiquidityPool[]>,
 *   runInLock: <T>(currency: string, operation: (pool: LiquidityPool | null) => Promise<T>) => Promise<T>,
 * }} LiquidityPoolRepositoryPort
 */

/**
 * Cotización en vivo devuelta por un proveedor de tasas FX.
 * @typedef {Readonly<{
 *   pair: string,
 *   rate: number,
 *   source: string,
 *   quotedAt: string,
 * }>} FxQuote
 */

/**
 * Puerto saliente para consultar tasas cambiarias en tiempo real.
 * @typedef {{
 *   getLiveRate: (pair: CurrencyPair, options?: { signal?: AbortSignal }) => Promise<FxQuote>,
 * }} FxRateProviderPort
 */

/**
 * Contexto enviado al motor de riesgo IA (Gemini/Claude) para enriquecer la evaluación.
 * @typedef {Readonly<{
 *   transactionId: string,
 *   idempotencyKey: string,
 *   pair: string,
 *   sourceAmount: string,
 *   sourceCurrency: string,
 *   expectedRate: number,
 *   metadata: Readonly<Record<string, unknown>>,
 * }>} RiskEvaluationInput
 */

/**
 * Puerto saliente para evaluación de riesgo financiero mediante LLM.
 * @typedef {{
 *   evaluateRisk: (input: RiskEvaluationInput, options?: { signal?: AbortSignal }) => Promise<RiskAssessment>,
 * }} RiskAssessmentPort
 */

/**
 * Registro persistente en la Dead Letter Queue (DLQ) para auditoría y reprocesamiento.
 * @typedef {Readonly<{
 *   id: string,
 *   transactionId: string | null,
 *   idempotencyKey: string,
 *   correlationId: string,
 *   payload: Record<string, unknown>,
 *   errorName: string,
 *   errorCode: string,
 *   errorMessage: string,
 *   stack: string | null,
 *   failedAt: string,
 *   status: 'PENDING' | 'REPROCESSED',
 *   attempts: number,
 * }>} DeadLetterEntry
 */

/**
 * Puerto de Unidad de Trabajo (Unit of Work) para ejecutar mutaciones multi-repositorio
 * de forma atómica (`BEGIN IMMEDIATE ... COMMIT / ROLLBACK` en SQLite o snapshot en JSON).
 * @typedef {{
 *   withTransaction: <T>(operation: () => Promise<T>) => Promise<T>,
 * }} UnitOfWorkPort
 */

/**
 * Actualización aplicada a una entrada existente de la DLQ cuando un replay vuelve a fallar.
 * @typedef {{
 *   transactionId: string | null,
 *   correlationId: string,
 *   errorName: string,
 *   errorCode: string,
 *   errorMessage: string,
 *   stack: string | null,
 *   failedAt: string,
 * }} DeadLetterReplayFailureUpdate
 */

/**
 * Puerto saliente para la Dead Letter Queue persistente.
 * @typedef {{
 *   enqueue: (entry: DeadLetterEntry) => Promise<void>,
 *   listPending: () => Promise<DeadLetterEntry[]>,
 *   findById: (id: string) => Promise<DeadLetterEntry | null>,
 *   markReprocessed: (id: string) => Promise<void>,
 *   recordReplayFailure: (id: string, update: DeadLetterReplayFailureUpdate) => Promise<DeadLetterEntry | null>,
 * }} DeadLetterQueuePort
 */

/**
 * Puerto de observabilidad estructurada.
 * @typedef {{
 *   debug: (message: string, fields?: Record<string, unknown>) => void,
 *   info: (message: string, fields?: Record<string, unknown>) => void,
 *   warn: (message: string, fields?: Record<string, unknown>) => void,
 *   error: (message: string, fields?: Record<string, unknown>) => void,
 * }} LoggerPort
 */

export {};
