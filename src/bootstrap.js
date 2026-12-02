/**
 * @fileoverview Composition Root (Inyección de Dependencias centralizada).
 *
 * NOTA PEDAGÓGICA DE ARQUITECTURA:
 * En Arquitectura Hexagonal, solo existe **un único lugar** donde se ensamblan
 * los adaptadores concretos con los casos de uso: el *Composition Root*.
 * Esto mantiene la configuración de entorno (`process.env`) y el ciclo de vida de
 * recursos (SQLite, pools, sockets) completamente desacoplados del dominio.
 */

import { LiquidityPool, Money, SlippagePolicy } from './domain/index.js';
import { EvaluateSlippageUseCase, ProcessSettlementUseCase } from './application/index.js';
import { StructuredLogger } from './infrastructure/observability/StructuredLogger.js';
import { createLedgerStore } from './infrastructure/persistence/index.js';
import { FxRateAdapter, LlmRiskAdapter } from './infrastructure/http/index.js';
import { CircuitBreaker, RetryPolicy, WorkerPool } from './infrastructure/resilience/index.js';

/**
 * @typedef {{
 *   host?: string,
 *   port?: number,
 *   hmacSecret?: string,
 *   apiAuthToken?: string,
 *   storageDriver?: 'sqlite' | 'json',
 *   dbPath?: string,
 *   jsonFallbackPath?: string,
 *   maxSlippageBps?: number,
 *   autoHedgeThresholdBps?: number,
 *   workerConcurrency?: number,
 *   llmProvider?: 'gemini' | 'claude' | 'simulated',
 *   llmApiKey?: string,
 *   fxApiUrl?: string,
 *   referenceRates?: Record<string, number>,
 *   logLevel?: 'debug' | 'info' | 'warn' | 'error',
 *   logSink?: (line: string, level: 'debug' | 'info' | 'warn' | 'error') => void,
 *   allowHeuristicFallback?: boolean,
 * }} AppConfigOverrides
 */

/**
 * Liquidez institucional inicial para entornos locales/demo cuando la BD está vacía.
 * @type {ReadonlyArray<{ currency: string, amount: string }>}
 */
const DEFAULT_SEED_POOLS = Object.freeze([
  { currency: 'EUR', amount: '500000.00' },
  { currency: 'USD', amount: '500000.00' },
  { currency: 'GBP', amount: '350000.00' },
  { currency: 'JPY', amount: '75000000' },
  { currency: 'VES', amount: '25000000.00' },
]);

/**
 * Parsea una variable de entorno numérica positiva con valor de respaldo seguro.
 * @param {string | undefined} raw
 * @param {number} fallback
 * @returns {number}
 */
function parsePositiveEnvNumber(raw, fallback) {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const DEFAULT_DEV_HMAC_SECRET = 'dev-sentinel-hmac-secret-change-me';
const DEFAULT_DEV_API_AUTH_TOKEN = 'dev-sentinel-api-token-change-me';

/**
 * Ensambla toda la aplicación y sus dependencias listas para HTTP o CLI.
 * @param {AppConfigOverrides} [overrides={}]
 */
export async function createApplication(overrides = {}) {
  const env = process.env;

  const resolvedHmacSecret = overrides.hmacSecret ?? (env.WEBHOOK_HMAC_SECRET || DEFAULT_DEV_HMAC_SECRET);
  if (env.NODE_ENV === 'production' && resolvedHmacSecret === DEFAULT_DEV_HMAC_SECRET) {
    throw new Error('WEBHOOK_HMAC_SECRET must be explicitly configured when NODE_ENV=production.');
  }

  const resolvedApiAuthToken =
    overrides.apiAuthToken ?? (env.API_AUTH_TOKEN || DEFAULT_DEV_API_AUTH_TOKEN);
  if (env.NODE_ENV === 'production' && resolvedApiAuthToken === DEFAULT_DEV_API_AUTH_TOKEN) {
    throw new Error('API_AUTH_TOKEN must be explicitly configured when NODE_ENV=production.');
  }

  const resolvedLlmProvider = /** @type {'gemini' | 'claude' | 'simulated'} */ (
    overrides.llmProvider ??
      (env.LLM_PROVIDER === 'gemini' || env.LLM_PROVIDER === 'claude' || env.LLM_PROVIDER === 'simulated'
        ? env.LLM_PROVIDER
        : env.GEMINI_API_KEY
          ? 'gemini'
          : env.ANTHROPIC_API_KEY
            ? 'claude'
            : 'simulated')
  );

  const resolvedLlmApiKey =
    overrides.llmApiKey ??
    (resolvedLlmProvider === 'claude'
      ? env.ANTHROPIC_API_KEY || undefined
      : resolvedLlmProvider === 'gemini'
        ? env.GEMINI_API_KEY || undefined
        : undefined);

  const config = {
    host: overrides.host ?? env.HOST ?? '0.0.0.0',
    port: overrides.port ?? parsePositiveEnvNumber(env.PORT, 3100),
    hmacSecret: resolvedHmacSecret,
    apiAuthToken: resolvedApiAuthToken,
    storageDriver: /** @type {'sqlite' | 'json'} */ (
      overrides.storageDriver ?? (env.STORAGE_DRIVER === 'json' ? 'json' : 'sqlite')
    ),
    dbPath: overrides.dbPath ?? env.DB_PATH ?? './data/fx-sentinel.db',
    jsonFallbackPath: overrides.jsonFallbackPath ?? env.JSON_FALLBACK_PATH ?? './data/fx-sentinel.json',
    maxSlippageBps: overrides.maxSlippageBps ?? parsePositiveEnvNumber(env.MAX_SLIPPAGE_BPS, 50),
    autoHedgeThresholdBps: overrides.autoHedgeThresholdBps ?? parsePositiveEnvNumber(env.AUTO_HEDGE_BPS, 20),
    workerConcurrency: overrides.workerConcurrency ?? parsePositiveEnvNumber(env.WORKER_CONCURRENCY, 5),
    llmProvider: resolvedLlmProvider,
    llmApiKey: resolvedLlmApiKey,
    fxApiUrl: overrides.fxApiUrl ?? (env.FX_API_URL || undefined),
    logLevel: /** @type {'debug' | 'info' | 'warn' | 'error'} */ (
      overrides.logLevel ?? (env.LOG_LEVEL ?? 'info')
    ),
    allowHeuristicFallback: overrides.allowHeuristicFallback ?? env.ALLOW_HEURISTIC_FALLBACK !== 'false',
  };

  const logger = new StructuredLogger({
    service: 'fx-sentinel-engine',
    minLevel: config.logLevel,
    sink: overrides.logSink,
  });

  const { driver: storageDriver, store } = await createLedgerStore({
    driver: config.storageDriver,
    dbPath: config.dbPath,
    jsonFallbackPath: config.jsonFallbackPath,
    logger,
  });

  const transactionRepo = store.transactionRepository;
  const liquidityPoolRepo = store.liquidityPoolRepository;
  const dlq = store.deadLetterQueue;

  // Sembramos pools institucionales base únicamente si la BD está vacía
  const existingPools = await liquidityPoolRepo.listAll();
  if (existingPools.length === 0) {
    for (const seed of DEFAULT_SEED_POOLS) {
      await liquidityPoolRepo.save(
        new LiquidityPool({
          id: `pool-${seed.currency.toLowerCase()}-primary`,
          available: Money.fromDecimal(seed.amount, seed.currency),
        }),
      );
    }
  }

  const slippagePolicy = new SlippagePolicy({
    maxSlippageBps: config.maxSlippageBps,
    autoHedgeThresholdBps: config.autoHedgeThresholdBps,
  });

  const fxRateProvider = new FxRateAdapter({
    apiUrl: config.fxApiUrl,
    referenceRates: overrides.referenceRates,
  });

  const riskProvider = new LlmRiskAdapter({
    provider: config.llmProvider,
    apiKey: config.llmApiKey,
  });

  const workerPool = new WorkerPool({
    maxConcurrency: config.workerConcurrency,
    maxQueueSize: 500,
  });

  const evaluateSlippageUseCase = new EvaluateSlippageUseCase({
    slippagePolicy,
    fxRateProvider,
    logger,
  });

  const processSettlementUseCase = new ProcessSettlementUseCase({
    transactionRepo,
    liquidityPoolRepo,
    unitOfWork: store,
    fxRateProvider,
    riskProvider,
    dlq,
    slippagePolicy,
    workerPool,
    logger,
    allowHeuristicFallback: config.allowHeuristicFallback,
    aiCircuitBreaker: new CircuitBreaker({
      name: 'llm-risk-provider',
      failureThreshold: 3,
      resetTimeoutMs: 15_000,
      onStateChange: (ev) => logger.warn('CircuitBreaker IA cambió de estado', ev),
    }),
    fxCircuitBreaker: new CircuitBreaker({
      name: 'fx-rate-provider',
      failureThreshold: 3,
      resetTimeoutMs: 10_000,
      onStateChange: (ev) => logger.warn('CircuitBreaker FX cambió de estado', ev),
    }),
    aiRetryPolicy: new RetryPolicy({ maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 1_500 }),
    fxRetryPolicy: new RetryPolicy({ maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 1_500 }),
  });

  return {
    config,
    storageDriver,
    logger,
    transactionRepo,
    liquidityPoolRepo,
    dlq,
    fxRateProvider,
    riskProvider,
    evaluateSlippageUseCase,
    processSettlementUseCase,
    async shutdown() {
      await processSettlementUseCase.drain();
      await store.close();
    },
  };
}
