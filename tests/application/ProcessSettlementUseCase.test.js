import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  LiquidityPool,
  Money,
  RISK_LEVELS,
  RiskAssessment,
  SLIPPAGE_VERDICTS,
  SlippagePolicy,
  TRANSACTION_STATUS,
  Transaction,
} from '../../src/domain/index.js';
import {
  EvaluateSlippageUseCase,
  ProcessSettlementUseCase,
} from '../../src/application/index.js';
import {
  JsonLedgerStore,
  SqliteLedgerStore,
} from '../../src/infrastructure/persistence/index.js';
import {
  CIRCUIT_STATES,
  CircuitBreaker,
  RetryPolicy,
  TransientInfrastructureError,
  WorkerPool,
} from '../../src/infrastructure/resilience/index.js';

/**
 * Dobles en memoria deterministas que implementan estrictamente los Puertos Hexagonales
 * para verificar lógica de aplicación, concurrencia y fallos sin tocar disco ni red.
 */
function createInMemoryHarness({
  initialEur = '100000.00',
  liveRate = 0.92,
  riskScore = 20,
  failSaveOnSettled = false,
} = {}) {
  /** @type {Map<string, ReturnType<Transaction['toJSON']>>} */
  const txById = new Map();
  /** @type {Map<string, string>} */
  const txIdByIdempotency = new Map();

  /** @type {Map<string, LiquidityPool>} */
  const pools = new Map([
    [
      'EUR',
      new LiquidityPool({
        id: 'pool-eur-test',
        available: Money.fromDecimal(initialEur, 'EUR'),
      }),
    ],
  ]);

  /** @type {Map<string, Promise<unknown>>} */
  const poolLocks = new Map();

  /** @type {import('../../src/application/ports/index.js').DeadLetterEntry[]} */
  const dlqEntries = [];

  const counters = {
    fxCalls: 0,
    riskCalls: 0,
    txSaves: 0,
  };

  /** @type {import('../../src/application/ports/index.js').TransactionRepositoryPort} */
  const transactionRepo = {
    async findById(id) {
      const snap = txById.get(id);
      return snap ? Transaction.rehydrate(snap) : null;
    },
    async findByIdempotencyKey(key) {
      const id = txIdByIdempotency.get(key);
      if (!id) return null;
      const snap = txById.get(id);
      return snap ? Transaction.rehydrate(snap) : null;
    },
    async save(tx) {
      counters.txSaves += 1;
      if (failSaveOnSettled && tx.status === TRANSACTION_STATUS.SETTLED) {
        throw new TransientInfrastructureError('SQLite SQLITE_BUSY simulated write crash');
      }
      txById.set(tx.id, tx.toJSON());
      txIdByIdempotency.set(tx.idempotencyKey.value, tx.id);
    },
    async listAll() {
      return [...txById.values()].map((s) => Transaction.rehydrate(s));
    },
  };

  /** @type {import('../../src/application/ports/index.js').LiquidityPoolRepositoryPort} */
  const liquidityPoolRepo = {
    async findByCurrency(currency) {
      return pools.get(currency) ?? null;
    },
    async save(pool) {
      pools.set(pool.currency, pool);
    },
    async listAll() {
      return [...pools.values()];
    },
    async runInLock(currency, operation) {
      const prev = poolLocks.get(currency) ?? Promise.resolve();
      /** @type {() => void} */
      let release = () => {};
      const next = new Promise((resolve) => {
        release = () => resolve(undefined);
      });
      poolLocks.set(currency, prev.then(() => next));

      await prev;
      try {
        return await operation(pools.get(currency) ?? null);
      } finally {
        release();
      }
    },
  };

  /** @type {import('../../src/application/ports/index.js').FxRateProviderPort} */
  const fxRateProvider = {
    async getLiveRate(pair) {
      counters.fxCalls += 1;
      await new Promise((r) => setTimeout(r, 5));
      return Object.freeze({
        pair: pair.symbol,
        rate: liveRate,
        source: 'mock-fx-feed',
        quotedAt: new Date().toISOString(),
      });
    },
  };

  /** @type {import('../../src/application/ports/index.js').RiskAssessmentPort} */
  const riskProvider = {
    async evaluateRisk() {
      counters.riskCalls += 1;
      await new Promise((r) => setTimeout(r, 5));
      return new RiskAssessment({
        score: riskScore,
        reasons: ['Evaluación LLM simulada completada'],
        provider: 'mock-gemini-2.5-flash',
      });
    },
  };

  /** @type {import('../../src/application/ports/index.js').DeadLetterQueuePort} */
  const dlq = {
    async enqueue(entry) {
      dlqEntries.push(entry);
    },
    async listPending() {
      return dlqEntries.filter((e) => e.status === 'PENDING');
    },
    async findById(id) {
      return dlqEntries.find((e) => e.id === id) ?? null;
    },
    async markReprocessed(id) {
      const idx = dlqEntries.findIndex((e) => e.id === id);
      if (idx >= 0) {
        dlqEntries[idx] = Object.freeze({
          ...dlqEntries[idx],
          status: 'REPROCESSED',
          attempts: dlqEntries[idx].attempts + 1,
        });
      }
    },
    async recordReplayFailure(id, update) {
      const idx = dlqEntries.findIndex((e) => e.id === id);
      if (idx < 0) return null;
      const updated = Object.freeze({
        ...dlqEntries[idx],
        transactionId: update.transactionId,
        correlationId: update.correlationId,
        errorName: update.errorName,
        errorCode: update.errorCode,
        errorMessage: update.errorMessage,
        stack: update.stack,
        failedAt: update.failedAt,
        status: /** @type {'PENDING'} */ ('PENDING'),
        attempts: dlqEntries[idx].attempts + 1,
      });
      dlqEntries[idx] = updated;
      return updated;
    },
  };

  return {
    transactionRepo,
    liquidityPoolRepo,
    fxRateProvider,
    riskProvider,
    dlq,
    dlqEntries,
    pools,
    counters,
  };
}

describe('Application Use Case: EvaluateSlippageUseCase', () => {
  it('evalúa slippage consultando la tasa en vivo del puerto FxRateProviderPort', async () => {
    const harness = createInMemoryHarness({ liveRate: 0.9965 });
    const useCase = new EvaluateSlippageUseCase({
      fxRateProvider: harness.fxRateProvider,
      slippagePolicy: new SlippagePolicy({ maxSlippageBps: 50, autoHedgeThresholdBps: 20 }),
    });

    const { evaluation, rateSource } = await useCase.execute({
      pair: 'USD/EUR',
      amount: '10000.00',
      expectedRate: 1.0,
    });

    assert.equal(rateSource, 'mock-fx-feed');
    assert.equal(evaluation.verdict, SLIPPAGE_VERDICTS.APPROVED_WITH_HEDGE);
    assert.equal(evaluation.slippageBps, 35);
    assert.equal(evaluation.hedgeBuffer.toString(), '35.00 EUR');
  });
});

describe('Application Use Case: ProcessSettlementUseCase', () => {
  it('liquida exitosamente con cobertura (hedge) y descuenta saldo exacto del LiquidityPool', async () => {
    // 1000 USD a expectedRate 1.0000, liveRate 0.9965 (35 bps -> APPROVED_WITH_HEDGE)
    // executedOutput = 996.50 EUR, hedgeBuffer = 3.50 EUR, total comprometido = 1000.00 EUR
    const harness = createInMemoryHarness({ initialEur: '5000.00', liveRate: 0.9965 });
    const useCase = new ProcessSettlementUseCase({
      transactionRepo: harness.transactionRepo,
      liquidityPoolRepo: harness.liquidityPoolRepo,
      fxRateProvider: harness.fxRateProvider,
      riskProvider: harness.riskProvider,
      dlq: harness.dlq,
      slippagePolicy: new SlippagePolicy({ maxSlippageBps: 50, autoHedgeThresholdBps: 20 }),
    });

    const result = await useCase.execute({
      idempotencyKey: 'wh_settlement_0001',
      pair: 'USD/EUR',
      amount: '1000.00',
      expectedRate: 1.0,
      correlationId: 'corr-happy-01',
    });

    assert.equal(result.deduplicated, false);
    assert.equal(result.dlqEntryId, null);
    assert.equal(result.correlationId, 'corr-happy-01');
    assert.equal(result.transaction.status, TRANSACTION_STATUS.SETTLED);
    assert.equal(result.transaction.settledAmount?.toString(), '996.50 EUR');
    assert.equal(result.transaction.hedgeBuffer?.toString(), '3.50 EUR');

    const eurPool = await harness.liquidityPoolRepo.findByCurrency('EUR');
    assert.equal(eurPool?.available.toString(), '4000.00 EUR');
    assert.equal(eurPool?.reserved.toString(), '0.00 EUR');
  });

  it('previene duplicación ante condición de carrera (10 webhooks idénticos simultáneos)', async () => {
    const harness = createInMemoryHarness({ initialEur: '10000.00', liveRate: 0.92 });
    const useCase = new ProcessSettlementUseCase({
      transactionRepo: harness.transactionRepo,
      liquidityPoolRepo: harness.liquidityPoolRepo,
      fxRateProvider: harness.fxRateProvider,
      riskProvider: harness.riskProvider,
      dlq: harness.dlq,
    });

    const command = {
      idempotencyKey: 'wh_race_condition_999',
      pair: 'USD/EUR',
      amount: '1000.00',
      expectedRate: 0.92,
    };

    // Disparamos 10 peticiones simultáneas con la misma X-Idempotency-Key
    const results = await Promise.all(Array.from({ length: 10 }, () => useCase.execute(command)));

    // Solo 1 ejecución financiera real ocurre
    assert.equal(harness.counters.riskCalls, 1);
    assert.equal(harness.counters.fxCalls, 1);

    const uniqueTxIds = new Set(results.map((r) => r.transaction.id));
    assert.equal(uniqueTxIds.size, 1);

    const nonDeduplicated = results.filter((r) => !r.deduplicated);
    const deduplicated = results.filter((r) => r.deduplicated);
    assert.equal(nonDeduplicated.length, 1);
    assert.equal(deduplicated.length, 9);

    // El pool solo descontó 920.00 EUR una única vez
    const eurPool = await harness.liquidityPoolRepo.findByCurrency('EUR');
    assert.equal(eurPool?.available.toString(), '9080.00 EUR');

    // Un reintento tardío posterior también se deduplica desde el repositorio
    const lateRetry = await useCase.execute(command);
    assert.equal(lateRetry.deduplicated, true);
    assert.equal(lateRetry.transaction.id, results[0].transaction.id);
    assert.equal(harness.counters.fxCalls, 1);
  });

  it('rechaza por slippage excesivo sin abrir CircuitBreaker ni ensuciar la DLQ', async () => {
    // 100 bps adverso > 50 bps máximo
    const harness = createInMemoryHarness({ initialEur: '10000.00', liveRate: 0.99 });
    const fxBreaker = new CircuitBreaker({ name: 'fx-test', failureThreshold: 2 });

    const useCase = new ProcessSettlementUseCase({
      transactionRepo: harness.transactionRepo,
      liquidityPoolRepo: harness.liquidityPoolRepo,
      fxRateProvider: harness.fxRateProvider,
      riskProvider: harness.riskProvider,
      dlq: harness.dlq,
      fxCircuitBreaker: fxBreaker,
      slippagePolicy: new SlippagePolicy({ maxSlippageBps: 50, autoHedgeThresholdBps: 20 }),
    });

    const result = await useCase.execute({
      idempotencyKey: 'wh_excessive_slippage_01',
      pair: 'USD/EUR',
      amount: '1000.00',
      expectedRate: 1.0,
    });

    assert.equal(result.transaction.status, TRANSACTION_STATUS.REJECTED);
    assert.equal(result.dlqEntryId, null);
    assert.equal(harness.dlqEntries.length, 0);
    assert.equal(fxBreaker.state, CIRCUIT_STATES.CLOSED);

    // Liquidez intacta
    const eurPool = await harness.liquidityPoolRepo.findByCurrency('EUR');
    assert.equal(eurPool?.available.toString(), '10000.00 EUR');
  });

  it('rechaza inmediatamente ante riesgo CRITICAL del LLM sin consultar FX ni tocar liquidez', async () => {
    const harness = createInMemoryHarness({ riskScore: 94 });
    const useCase = new ProcessSettlementUseCase({
      transactionRepo: harness.transactionRepo,
      liquidityPoolRepo: harness.liquidityPoolRepo,
      fxRateProvider: harness.fxRateProvider,
      riskProvider: harness.riskProvider,
      dlq: harness.dlq,
    });

    const result = await useCase.execute({
      idempotencyKey: 'wh_critical_risk_01',
      pair: 'USD/EUR',
      amount: '500.00',
      expectedRate: 0.92,
    });

    assert.equal(result.transaction.status, TRANSACTION_STATUS.REJECTED);
    assert.equal(result.transaction.riskAssessment?.level, RISK_LEVELS.CRITICAL);
    assert.equal(harness.counters.fxCalls, 0);
  });

  it('degrada a motor heurístico de respaldo cuando el CircuitBreaker del LLM se abre', async () => {
    const harness = createInMemoryHarness({ liveRate: 0.92 });
    let aiAttempts = 0;

    const brokenRiskProvider = {
      async evaluateRisk() {
        aiAttempts += 1;
        throw new TransientInfrastructureError('Gemini API 503 Unavailable');
      },
    };

    const aiBreaker = new CircuitBreaker({
      name: 'ai-test-breaker',
      failureThreshold: 2,
      resetTimeoutMs: 60_000,
    });

    const fastRetry = new RetryPolicy({
      maxAttempts: 2,
      baseDelayMs: 1,
      maxDelayMs: 5,
      sleepFn: async () => {},
    });

    const useCase = new ProcessSettlementUseCase({
      transactionRepo: harness.transactionRepo,
      liquidityPoolRepo: harness.liquidityPoolRepo,
      fxRateProvider: harness.fxRateProvider,
      riskProvider: brokenRiskProvider,
      dlq: harness.dlq,
      aiCircuitBreaker: aiBreaker,
      aiRetryPolicy: fastRetry,
      allowHeuristicFallback: true,
    });

    // 1ra tx agota 2 intentos -> abre el CircuitBreaker y degrada a fallback heurístico
    const res1 = await useCase.execute({
      idempotencyKey: 'wh_ai_fallback_01',
      pair: 'USD/EUR',
      amount: '1000.00',
      expectedRate: 0.92,
    });

    assert.equal(aiBreaker.state, CIRCUIT_STATES.OPEN);
    assert.equal(aiAttempts, 2);
    assert.equal(res1.transaction.status, TRANSACTION_STATUS.SETTLED);
    assert.equal(res1.transaction.riskAssessment?.isFallback, true);
    assert.equal(res1.transaction.riskAssessment?.provider, 'heuristic-fallback-v1');

    // 2da tx con el breaker OPEN falla rápido sin volver a llamar a la red (aiAttempts sigue en 2)
    const res2 = await useCase.execute({
      idempotencyKey: 'wh_ai_fallback_02',
      pair: 'USD/EUR',
      amount: '1000.00',
      expectedRate: 0.92,
    });

    assert.equal(aiAttempts, 2);
    assert.equal(res2.transaction.status, TRANSACTION_STATUS.SETTLED);
    assert.equal(res2.transaction.riskAssessment?.isFallback, true);
  });

  it('enruta a la Dead Letter Queue (DLQ) con stack trace y correlationId si el proveedor FX cae', async () => {
    const harness = createInMemoryHarness({ initialEur: '10000.00' });
    let fxAttempts = 0;

    const brokenFxProvider = {
      async getLiveRate() {
        fxAttempts += 1;
        throw new TransientInfrastructureError('FX upstream ECONNRESET');
      },
    };

    const useCase = new ProcessSettlementUseCase({
      transactionRepo: harness.transactionRepo,
      liquidityPoolRepo: harness.liquidityPoolRepo,
      fxRateProvider: brokenFxProvider,
      riskProvider: harness.riskProvider,
      dlq: harness.dlq,
      fxRetryPolicy: new RetryPolicy({
        maxAttempts: 3,
        baseDelayMs: 1,
        maxDelayMs: 5,
        sleepFn: async () => {},
      }),
    });

    const result = await useCase.execute({
      idempotencyKey: 'wh_fx_outage_dlq_01',
      pair: 'USD/EUR',
      amount: '1000.00',
      expectedRate: 0.92,
      correlationId: 'corr-dlq-trace-42',
    });

    assert.equal(fxAttempts, 3);
    assert.equal(result.transaction.status, TRANSACTION_STATUS.FAILED_DLQ);
    assert.ok(result.dlqEntryId);

    const pending = await harness.dlq.listPending();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].id, result.dlqEntryId);
    assert.equal(pending[0].correlationId, 'corr-dlq-trace-42');
    assert.equal(pending[0].errorCode, 'INFRA_TRANSIENT_FAILURE');
    assert.match(pending[0].stack ?? '', /TransientInfrastructureError/);

    // Liquidez intacta
    const eurPool = await harness.liquidityPoolRepo.findByCurrency('EUR');
    assert.equal(eurPool?.available.toString(), '10000.00 EUR');
  });

  it('ejecuta rollback de reserva de liquidez si falla la persistencia del ledger (cero fondos zombies)', async () => {
    const harness = createInMemoryHarness({
      initialEur: '10000.00',
      liveRate: 0.92,
      failSaveOnSettled: true,
    });

    const useCase = new ProcessSettlementUseCase({
      transactionRepo: harness.transactionRepo,
      liquidityPoolRepo: harness.liquidityPoolRepo,
      fxRateProvider: harness.fxRateProvider,
      riskProvider: harness.riskProvider,
      dlq: harness.dlq,
    });

    const result = await useCase.execute({
      idempotencyKey: 'wh_db_crash_rollback_01',
      pair: 'USD/EUR',
      amount: '1000.00',
      expectedRate: 0.92,
    });

    // Nunca se reporta SETTLED si el commit en ledger falló
    assert.equal(result.transaction.status, TRANSACTION_STATUS.FAILED_DLQ);
    assert.ok(result.dlqEntryId);

    // La reserva fue compensada: available vuelve exactamente a 10,000.00 EUR y reserved a 0.00 EUR
    const eurPool = await harness.liquidityPoolRepo.findByCurrency('EUR');
    assert.equal(eurPool?.available.toString(), '10000.00 EUR');
    assert.equal(eurPool?.reserved.toString(), '0.00 EUR');
  });

  it('procesa un lote concurrente con WorkerPool respetando límite de concurrencia y saldo exacto', async () => {
    const harness = createInMemoryHarness({ initialEur: '10000.00', liveRate: 0.9 });
    const workerPool = new WorkerPool({ maxConcurrency: 3 });

    const useCase = new ProcessSettlementUseCase({
      transactionRepo: harness.transactionRepo,
      liquidityPoolRepo: harness.liquidityPoolRepo,
      fxRateProvider: harness.fxRateProvider,
      riskProvider: harness.riskProvider,
      dlq: harness.dlq,
      workerPool,
    });

    // 10 liquidaciones de 100.00 USD @ 0.90 = 90.00 EUR cada una -> 900.00 EUR total
    const commands = Array.from({ length: 10 }, (_, idx) => ({
      idempotencyKey: `wh_batch_item_${String(idx + 1).padStart(4, '0')}`,
      pair: 'USD/EUR',
      amount: '100.00',
      expectedRate: 0.9,
      correlationId: `corr-batch-${idx + 1}`,
    }));

    const settledResults = await useCase.executeBatch(commands);
    await useCase.drain();

    assert.equal(settledResults.length, 10);
    for (let i = 0; i < settledResults.length; i += 1) {
      const r = settledResults[i];
      assert.equal(r.status, 'fulfilled');
      if (r.status === 'fulfilled') {
        assert.equal(r.value.transaction.status, TRANSACTION_STATUS.SETTLED);
        assert.equal(r.value.correlationId, `corr-batch-${i + 1}`);
      }
    }

    assert.equal(workerPool.getMetrics().peakActiveCount <= 3, true);
    const eurPool = await harness.liquidityPoolRepo.findByCurrency('EUR');
    assert.equal(eurPool?.available.toString(), '9100.00 EUR');
    assert.equal(eurPool?.reserved.toString(), '0.00 EUR');
  });

  it('enruta webhooks individuales (execute) a través de WorkerPool respetando maxConcurrency', async () => {
    const harness = createInMemoryHarness({ initialEur: '10000.00', liveRate: 0.9 });
    const workerPool = new WorkerPool({ maxConcurrency: 2, maxQueueSize: 50 });

    const useCase = new ProcessSettlementUseCase({
      transactionRepo: harness.transactionRepo,
      liquidityPoolRepo: harness.liquidityPoolRepo,
      fxRateProvider: harness.fxRateProvider,
      riskProvider: harness.riskProvider,
      dlq: harness.dlq,
      workerPool,
    });

    const results = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        useCase.execute({
          idempotencyKey: `wh_single_pool_${String(idx + 1).padStart(4, '0')}`,
          pair: 'USD/EUR',
          amount: '100.00',
          expectedRate: 0.9,
        }),
      ),
    );
    await useCase.drain();

    assert.equal(results.every((r) => r.transaction.status === TRANSACTION_STATUS.SETTLED), true);
    assert.equal(workerPool.getMetrics().peakActiveCount, 2);
    assert.equal(workerPool.getMetrics().completedCount, 8);
    const eurPool = await harness.liquidityPoolRepo.findByCurrency('EUR');
    assert.equal(eurPool?.available.toString(), '9280.00 EUR');
  });

  it('revierte atómicamente en SQLite (BEGIN IMMEDIATE/ROLLBACK) y compensa sin InsufficientLiquidityError si falla save(pool)', async () => {
    const store = await SqliteLedgerStore.open(':memory:');
    try {
      await store.liquidityPoolRepository.save(
        new LiquidityPool({
          id: 'pool-eur-sqlite-tx',
          available: Money.fromDecimal('10000.00', 'EUR'),
        }),
      );

      const harness = createInMemoryHarness({ liveRate: 0.92 });
      const basePoolRepo = store.liquidityPoolRepository;
      /** @type {import('../../src/application/ports/index.js').LiquidityPoolRepositoryPort} */
      const failingPoolRepo = {
        ...basePoolRepo,
        save: async () => {
          throw new TransientInfrastructureError('SQLite disk full on save(pool)');
        },
      };

      const useCase = new ProcessSettlementUseCase({
        transactionRepo: store.transactionRepository,
        liquidityPoolRepo: failingPoolRepo,
        unitOfWork: store,
        fxRateProvider: harness.fxRateProvider,
        riskProvider: harness.riskProvider,
        dlq: store.deadLetterQueue,
      });

      const result = await useCase.execute({
        idempotencyKey: 'wh_sqlite_atomic_rollback_01',
        pair: 'USD/EUR',
        amount: '1000.00',
        expectedRate: 0.92,
      });

      // Nunca debe degradarse a REJECTED por InsufficientLiquidityError ni reportar SETTLED
      assert.equal(result.transaction.status, TRANSACTION_STATUS.FAILED_DLQ);
      assert.ok(result.dlqEntryId);

      // Verificamos rollback atómico en SQLite: cero transacciones SETTLED y liquidez 100% intacta
      const settledTxs = await store.transactionRepository.listAll({ status: TRANSACTION_STATUS.SETTLED });
      assert.equal(settledTxs.length, 0);

      const storedTx = await store.transactionRepository.findByIdempotencyKey('wh_sqlite_atomic_rollback_01');
      assert.equal(storedTx?.status, TRANSACTION_STATUS.FAILED_DLQ);

      const eurPool = await store.liquidityPoolRepository.findByCurrency('EUR');
      assert.equal(eurPool?.available.toString(), '10000.00 EUR');
      assert.equal(eurPool?.reserved.toString(), '0.00 EUR');
    } finally {
      await store.close();
    }
  });

  it('revierte atómicamente en JsonLedgerStore cuando falla save(pool) dentro de withTransaction', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fx-sentinel-json-tx-'));
    const jsonPath = join(dir, 'atomic-tx.json');
    const store = new JsonLedgerStore(jsonPath);

    try {
      await store.liquidityPoolRepository.save(
        new LiquidityPool({
          id: 'pool-eur-json-tx',
          available: Money.fromDecimal('5000.00', 'EUR'),
        }),
      );

      const harness = createInMemoryHarness({ liveRate: 0.92 });
      const basePoolRepo = store.liquidityPoolRepository;
      /** @type {import('../../src/application/ports/index.js').LiquidityPoolRepositoryPort} */
      const failingPoolRepo = {
        ...basePoolRepo,
        save: async () => {
          throw new TransientInfrastructureError('Simulated JSON pool save failure');
        },
      };

      const useCase = new ProcessSettlementUseCase({
        transactionRepo: store.transactionRepository,
        liquidityPoolRepo: failingPoolRepo,
        unitOfWork: store,
        fxRateProvider: harness.fxRateProvider,
        riskProvider: harness.riskProvider,
        dlq: store.deadLetterQueue,
      });

      const result = await useCase.execute({
        idempotencyKey: 'wh_json_atomic_rollback_01',
        pair: 'USD/EUR',
        amount: '500.00',
        expectedRate: 0.92,
      });

      assert.equal(result.transaction.status, TRANSACTION_STATUS.FAILED_DLQ);
      assert.ok(result.dlqEntryId);

      // Cero transacciones SETTLED persistidas y saldo intacto en memoria y disco
      const settledTxs = await store.transactionRepository.listAll({ status: TRANSACTION_STATUS.SETTLED });
      assert.equal(settledTxs.length, 0);

      const eurPool = await store.liquidityPoolRepository.findByCurrency('EUR');
      assert.equal(eurPool?.available.toString(), '5000.00 EUR');
      assert.equal(eurPool?.reserved.toString(), '0.00 EUR');

      // Relectura fría desde disco
      await store.close();
      const reloaded = new JsonLedgerStore(jsonPath);
      const diskPool = await reloaded.liquidityPoolRepository.findByCurrency('EUR');
      assert.equal(diskPool?.available.toString(), '5000.00 EUR');
      assert.equal(
        (await reloaded.transactionRepository.listAll({ status: TRANSACTION_STATUS.SETTLED })).length,
        0,
      );
      await reloaded.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
