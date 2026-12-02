/**
 * @fileoverview Caso de Uso principal `ProcessSettlementUseCase`.
 *
 * NOTA PEDAGÓGICA DE ARQUITECTURA:
 * Este es el orquestador central del microservicio. Demuestra cómo combinar
 * reglas de dominio puras con tolerancia a fallos de grado bancario:
 *
 * 1. **Idempotencia Doble Capa (Persistencia + In-Flight Deduplication)**:
 *    Si 10 copias del mismo webhook (`X-Idempotency-Key`) llegan en el mismo milisegundo,
 *    consultar solo la base de datos no basta porque la primera petición aún no ha hecho
 *    `save()`. El mapa `#inFlightByKey` colapsa las peticiones simultáneas sobre la misma
 *    promesa (*single-flight pattern*), garantizando ejecución financiera estrictamente única.
 * 2. **Aislamiento de Fallos con Circuit Breakers independientes**:
 *    El proveedor de IA y el proveedor de tasas FX tienen disyuntores separados.
 *    Si Gemini/Claude cae, su breaker se abre y degrada graciosamente a un motor
 *    heurístico determinista (`isFallback: true`) sin paralizar la liquidación FX.
 * 3. **Compensación de Liquidez en Dos Fases**:
 *    Si la persistencia final del ledger falla tras reservar liquidez, el bloque `catch`
 *    ejecuta `pool.releaseReservation(...)` evitando fondos congelados (*zombie reservations*).
 * 4. **Enrutamiento a Dead Letter Queue (DLQ)**:
 *    Los rechazos de negocio (`ExcessiveSlippageError`, riesgo `CRITICAL`, falta de liquidez)
 *    terminan limpiamente en `REJECTED`. Solo fallos técnicos irrecuperables tras agotar
 *    reintentos van a `FAILED_DLQ` + `DeadLetterQueuePort` con `correlationId` y stack trace.
 */

import { randomUUID } from 'node:crypto';
import {
  CurrencyPair,
  DomainError,
  ExcessiveSlippageError,
  IdempotencyKey,
  InsufficientLiquidityError,
  Money,
  RiskAssessment,
  SlippagePolicy,
  Transaction,
} from '../../domain/index.js';
import {
  getCorrelationId,
  runWithCorrelation,
} from '../../infrastructure/observability/CorrelationContext.js';
import {
  CircuitBreaker,
  ResilienceError,
  RetryPolicy,
  WorkerPool,
} from '../../infrastructure/resilience/index.js';

/**
 * @typedef {import('../ports/index.js').TransactionRepositoryPort} TransactionRepositoryPort
 * @typedef {import('../ports/index.js').LiquidityPoolRepositoryPort} LiquidityPoolRepositoryPort
 * @typedef {import('../ports/index.js').UnitOfWorkPort} UnitOfWorkPort
 * @typedef {import('../ports/index.js').FxRateProviderPort} FxRateProviderPort
 * @typedef {import('../ports/index.js').RiskAssessmentPort} RiskAssessmentPort
 * @typedef {import('../ports/index.js').DeadLetterQueuePort} DeadLetterQueuePort
 * @typedef {import('../ports/index.js').LoggerPort} LoggerPort
 * @typedef {import('../ports/index.js').DeadLetterEntry} DeadLetterEntry
 */

/**
 * Comando de entrada (DTO) proveniente de un webhook HTTP, CLI o lote.
 * @typedef {{
 *   idempotencyKey: string,
 *   pair: string,
 *   amount: string | number,
 *   expectedRate: number,
 *   metadata?: Record<string, unknown>,
 *   correlationId?: string,
 *   replayOfDlqId?: string,
 * }} ProcessSettlementCommand
 */

/**
 * Resultado estructurado del procesamiento de una liquidación.
 * @typedef {Readonly<{
 *   transaction: Transaction,
 *   deduplicated: boolean,
 *   correlationId: string,
 *   dlqEntryId: string | null,
 * }>} SettlementResult
 */

/**
 * Motor heurístico determinista de respaldo cuando el proveedor LLM está degradado
 * o su Circuit Breaker está abierto. Aplica criterios conservadores auditables.
 *
 * @param {Transaction} tx
 * @param {unknown} cause
 * @returns {RiskAssessment}
 */
function buildHeuristicFallbackRisk(tx, cause) {
  /** @type {string[]} */
  const reasons = [
    `Fallback heurístico activado por indisponibilidad del proveedor LLM (${cause instanceof Error ? cause.message : String(cause)})`,
  ];

  // Score base conservador (40 = MEDIUM) por ausencia de análisis semántico IA
  let score = 40;

  // Regla heurística: montos elevados (>= 25,000 unidades base) elevan escrutinio
  const scaleFactor = 10n ** BigInt(tx.sourceAmount.scale);
  const wholeUnits = tx.sourceAmount.minorUnits / scaleFactor;
  if (wholeUnits >= 50_000n) {
    score += 30;
    reasons.push('Monto institucional >= 50,000 unidades base en modo degradado (requiere revisión).');
  } else if (wholeUnits >= 25_000n) {
    score += 15;
    reasons.push('Monto elevado >= 25,000 unidades base en modo degradado.');
  }

  // Regla heurística: divisas de alta volatilidad emergente suman precaución
  if (tx.pair.quote === 'VES' || tx.pair.base === 'VES') {
    score += 10;
    reasons.push('Par con alta volatilidad cambiaria histórica.');
  }

  return new RiskAssessment({
    score: Math.min(80, score),
    reasons,
    provider: 'heuristic-fallback-v1',
    isFallback: true,
  });
}

/**
 * Orquestador principal de liquidaciones FX con resiliencia e idempotencia.
 */
export class ProcessSettlementUseCase {
  /** @type {TransactionRepositoryPort} */
  #transactionRepo;

  /** @type {LiquidityPoolRepositoryPort} */
  #liquidityPoolRepo;

  /** @type {UnitOfWorkPort} */
  #unitOfWork;

  /** @type {FxRateProviderPort} */
  #fxRateProvider;

  /** @type {RiskAssessmentPort} */
  #riskProvider;

  /** @type {DeadLetterQueuePort} */
  #dlq;

  /** @type {SlippagePolicy} */
  #slippagePolicy;

  /** @type {CircuitBreaker} */
  #aiCircuitBreaker;

  /** @type {CircuitBreaker} */
  #fxCircuitBreaker;

  /** @type {RetryPolicy} */
  #aiRetryPolicy;

  /** @type {RetryPolicy} */
  #fxRetryPolicy;

  /** @type {WorkerPool} */
  #workerPool;

  /** @type {LoggerPort | undefined} */
  #logger;

  /** @type {boolean} */
  #allowHeuristicFallback;

  /**
   * Mapa de deduplicación en vuelo (*single-flight*): evita condiciones de carrera
   * cuando webhooks idénticos llegan simultáneamente antes de persistir el primero.
   * @type {Map<string, Promise<SettlementResult>>}
   */
  #inFlightByKey = new Map();

  /**
   * @param {{
   *   transactionRepo: TransactionRepositoryPort,
   *   liquidityPoolRepo: LiquidityPoolRepositoryPort,
   *   unitOfWork?: UnitOfWorkPort,
   *   fxRateProvider: FxRateProviderPort,
   *   riskProvider: RiskAssessmentPort,
   *   dlq: DeadLetterQueuePort,
   *   slippagePolicy?: SlippagePolicy,
   *   aiCircuitBreaker?: CircuitBreaker,
   *   fxCircuitBreaker?: CircuitBreaker,
   *   aiRetryPolicy?: RetryPolicy,
   *   fxRetryPolicy?: RetryPolicy,
   *   workerPool?: WorkerPool,
   *   logger?: LoggerPort,
   *   allowHeuristicFallback?: boolean,
   * }} deps
   */
  constructor({
    transactionRepo,
    liquidityPoolRepo,
    unitOfWork = { withTransaction: (operation) => operation() },
    fxRateProvider,
    riskProvider,
    dlq,
    slippagePolicy = new SlippagePolicy(),
    aiCircuitBreaker,
    fxCircuitBreaker,
    aiRetryPolicy,
    fxRetryPolicy,
    workerPool = new WorkerPool({ maxConcurrency: 5 }),
    logger,
    allowHeuristicFallback = true,
  }) {
    this.#transactionRepo = transactionRepo;
    this.#liquidityPoolRepo = liquidityPoolRepo;
    this.#unitOfWork = unitOfWork;
    this.#fxRateProvider = fxRateProvider;
    this.#riskProvider = riskProvider;
    this.#dlq = dlq;
    this.#slippagePolicy = slippagePolicy;
    this.#logger = logger;
    this.#allowHeuristicFallback = allowHeuristicFallback;
    this.#workerPool = workerPool;

    this.#aiCircuitBreaker =
      aiCircuitBreaker ??
      new CircuitBreaker({
        name: 'llm-risk-provider',
        failureThreshold: 3,
        resetTimeoutMs: 15_000,
        onStateChange: (ev) => this.#logger?.warn('Cambio de estado en CircuitBreaker IA', ev),
      });

    this.#fxCircuitBreaker =
      fxCircuitBreaker ??
      new CircuitBreaker({
        name: 'fx-rate-provider',
        failureThreshold: 3,
        resetTimeoutMs: 10_000,
        onStateChange: (ev) => this.#logger?.warn('Cambio de estado en CircuitBreaker FX', ev),
      });

    this.#aiRetryPolicy =
      aiRetryPolicy ??
      new RetryPolicy({
        maxAttempts: 3,
        baseDelayMs: 100,
        maxDelayMs: 2_000,
        onRetry: (info) =>
          this.#logger?.warn('Reintentando evaluación de riesgo IA', {
            attempt: info.attempt,
            maxAttempts: info.maxAttempts,
            delayMs: info.delayMs,
          }),
      });

    this.#fxRetryPolicy =
      fxRetryPolicy ??
      new RetryPolicy({
        maxAttempts: 3,
        baseDelayMs: 100,
        maxDelayMs: 2_000,
        onRetry: (info) =>
          this.#logger?.warn('Reintentando obtención de tasa FX', {
            attempt: info.attempt,
            maxAttempts: info.maxAttempts,
            delayMs: info.delayMs,
          }),
      });
  }

  /**
   * Expone estado de salud de los componentes de resiliencia internos.
   */
  getResilienceHealth() {
    return Object.freeze({
      aiCircuitBreaker: this.#aiCircuitBreaker.getMetrics(),
      fxCircuitBreaker: this.#fxCircuitBreaker.getMetrics(),
      workerPool: this.#workerPool.getMetrics(),
      inFlightIdempotencyKeys: this.#inFlightByKey.size,
    });
  }

  /**
   * Procesa una liquidación FX garantizando idempotencia, control de slippage,
   * evaluación de riesgo IA y enrutamiento a DLQ ante fallos irrecuperables.
   *
   * @param {ProcessSettlementCommand} command
   * @param {{ signal?: AbortSignal }} [options={}]
   * @returns {Promise<SettlementResult>}
   */
  async execute(command, { signal } = {}) {
    // 1. Validación estricta en frontera -> Domain Value Objects (falla rápido con DomainError)
    const idempotencyKey = IdempotencyKey.from(command.idempotencyKey);
    const pair = CurrencyPair.fromString(command.pair);
    const sourceAmount = Money.fromDecimal(command.amount, pair.base);

    const keyStr = idempotencyKey.value;

    // 2A. Single-flight: si ya hay una ejecución en curso con esta misma clave, la reutilizamos
    const inFlight = this.#inFlightByKey.get(keyStr);
    if (inFlight) {
      this.#logger?.info('Webhook duplicado detectado en vuelo (single-flight deduplication)', {
        idempotencyKey: keyStr,
      });
      const primaryResult = await inFlight;
      return Object.freeze({
        ...primaryResult,
        deduplicated: true,
      });
    }

    const callerCorrelationId =
      command.correlationId ??
      (getCorrelationId() !== 'no-correlation' ? getCorrelationId() : undefined);

    const runPipeline = () =>
      this.#executePipeline({
        idempotencyKey,
        pair,
        sourceAmount,
        expectedRate: command.expectedRate,
        metadata: command.metadata ?? {},
        rawPayload: { ...command },
        replayOfDlqId: command.replayOfDlqId,
        signal,
      });

    // Enrutamos siempre por WorkerPool para acotar la concurrencia máxima incluso en webhooks individuales
    const promise = this.#workerPool.execute(() =>
      runWithCorrelation(runPipeline, {
        correlationId: callerCorrelationId,
        operation: 'ProcessSettlement',
      }),
    );

    this.#inFlightByKey.set(keyStr, promise);

    try {
      return await promise;
    } finally {
      this.#inFlightByKey.delete(keyStr);
    }
  }

  /**
   * Procesa un lote de webhooks respetando la concurrencia acotada del `WorkerPool`
   * (delegada a `execute()` para evitar doble adquisición de slots/deadlock) y
   * aislando el `correlationId` de cada operación para trazabilidad limpia.
   *
   * @param {readonly ProcessSettlementCommand[]} commands
   * @param {{ signal?: AbortSignal }} [options={}]
   * @returns {Promise<Array<PromiseSettledResult<SettlementResult>>>}
   */
  async executeBatch(commands, { signal } = {}) {
    return Promise.allSettled(
      commands.map((cmd) =>
        runWithCorrelation(() => this.execute(cmd, { signal }), {
          correlationId: cmd.correlationId,
          operation: 'ProcessSettlementBatchItem',
        }),
      ),
    );
  }

  /**
   * Espera a que terminen todas las operaciones activas del WorkerPool (Graceful Shutdown).
   * @returns {Promise<void>}
   */
  async drain() {
    await this.#workerPool.drain();
    if (this.#inFlightByKey.size > 0) {
      await Promise.allSettled([...this.#inFlightByKey.values()]);
    }
  }

  /**
   * @param {{
   *   idempotencyKey: IdempotencyKey,
   *   pair: CurrencyPair,
   *   sourceAmount: Money,
   *   expectedRate: number,
   *   metadata: Record<string, unknown>,
   *   rawPayload: Record<string, unknown>,
   *   replayOfDlqId?: string,
   *   signal?: AbortSignal,
   * }} ctx
   * @returns {Promise<SettlementResult>}
   */
  async #executePipeline(ctx) {
    const correlationId = getCorrelationId();

    // 2B. Idempotencia persistida: si ya fue procesada en el pasado, devolvemos el registro exacto
    const existing = await this.#transactionRepo.findByIdempotencyKey(ctx.idempotencyKey.value);
    if (existing) {
      this.#logger?.info('Operación deduplicada desde el repositorio', {
        transactionId: existing.id,
        idempotencyKey: ctx.idempotencyKey.value,
        status: existing.status,
      });
      return Object.freeze({
        transaction: existing,
        deduplicated: true,
        correlationId,
        dlqEntryId: null,
      });
    }

    const tx = new Transaction({
      idempotencyKey: ctx.idempotencyKey,
      pair: ctx.pair,
      sourceAmount: ctx.sourceAmount,
      expectedRate: ctx.expectedRate,
      metadata: {
        ...ctx.metadata,
        correlationId,
      },
    });

    this.#logger?.info('Iniciando procesamiento de liquidación FX', {
      transactionId: tx.id,
      idempotencyKey: tx.idempotencyKey.value,
      pair: tx.pair.symbol,
      sourceAmount: tx.sourceAmount.toString(),
      expectedRate: tx.expectedRate,
    });

    try {
      // 3. Evaluación de Riesgo IA (con Circuit Breaker + Retry + Fallback heurístico opcional)
      const riskAssessment = await this.#evaluateRiskWithResilience(tx, ctx.signal);
      tx.applyRiskAssessment(riskAssessment);

      if (tx.status === 'REJECTED') {
        await this.#transactionRepo.save(tx);
        this.#logger?.warn('Transacción rechazada por evaluación de riesgo CRITICAL', {
          transactionId: tx.id,
          riskScore: riskAssessment.score,
          provider: riskAssessment.provider,
        });
        return Object.freeze({
          transaction: tx,
          deduplicated: false,
          correlationId,
          dlqEntryId: null,
        });
      }

      // 4. Obtención de tasa FX en vivo (con Circuit Breaker + Exponential Backoff + Jitter)
      const liveQuote = await this.#fxRetryPolicy.execute(
        () => this.#fxCircuitBreaker.execute(() => this.#fxRateProvider.getLiveRate(tx.pair, { signal: ctx.signal })),
        { signal: ctx.signal },
      );

      // 5. Política de protección contra Slippage (Dominio puro)
      const slippageEval = this.#slippagePolicy.assertWithinLimits({
        pair: tx.pair,
        sourceAmount: tx.sourceAmount,
        expectedRate: tx.expectedRate,
        executedRate: liveQuote.rate,
      });

      // 6. Liquidación atómica (reserve -> save(tx) -> commit -> save(pool)) bajo UnitOfWork + Lock por divisa
      const totalQuoteNeeded = slippageEval.executedOutput.add(slippageEval.hedgeBuffer);
      const preSettleSnapshot = tx.toJSON();

      await this.#liquidityPoolRepo.runInLock(tx.pair.quote, async (pool) => {
        if (!pool) {
          throw new InsufficientLiquidityError({
            poolId: `missing-pool-${tx.pair.quote}`,
            currency: tx.pair.quote,
            requested: totalQuoteNeeded.toString(),
            available: Money.zero(tx.pair.quote).toString(),
          });
        }

        /** @type {'INIT' | 'RESERVED' | 'COMMITTED'} */
        let settlementPhase = 'INIT';

        try {
          await this.#unitOfWork.withTransaction(async () => {
            // Fase 1: Reservar fondos
            pool.reserve(totalQuoteNeeded);
            settlementPhase = 'RESERVED';

            // Fase 2A: Confirmar liquidación y persistir ledger inmutable
            tx.settle({
              executedRate: liveQuote.rate,
              settledAmount: slippageEval.executedOutput,
              slippageBps: slippageEval.slippageBps,
              hedgeBuffer: slippageEval.hedgeBuffer,
            });

            await this.#transactionRepo.save(tx);

            // Fase 2B: Confirmar consumo definitivo de liquidez y persistir pool
            pool.commitReservation(totalQuoteNeeded);
            settlementPhase = 'COMMITTED';
            await this.#liquidityPoolRepo.save(pool);
          });
        } catch (commitError) {
          // Si falló antes de reservar (ej. InsufficientLiquidityError en pool.reserve), propagamos tal cual
          if (settlementPhase === 'INIT') {
            throw commitError;
          }

          // Compensación segura en memoria según la fase exacta (nunca lanza InsufficientLiquidityError post-commit)
          if (settlementPhase === 'RESERVED') {
            pool.releaseReservation(totalQuoteNeeded);
          } else if (settlementPhase === 'COMMITTED') {
            pool.deposit(totalQuoteNeeded);
          }

          // Rehidratamos el estado pre-liquidación para que nunca se reporte SETTLED tras rollback
          const rolledBackTx = Transaction.rehydrate(preSettleSnapshot);
          throw Object.assign(
            commitError instanceof Error ? commitError : new Error(String(commitError)),
            { _rolledBackTx: rolledBackTx },
          );
        }
      });

      this.#logger?.info('Liquidación FX completada exitosamente', {
        transactionId: tx.id,
        pair: tx.pair.symbol,
        settledAmount: tx.settledAmount?.toString(),
        hedgeBuffer: tx.hedgeBuffer?.toString(),
        slippageBps: tx.slippageBps,
        riskLevel: riskAssessment.level,
        riskIsFallback: riskAssessment.isFallback,
      });

      return Object.freeze({
        transaction: tx,
        deduplicated: false,
        correlationId,
        dlqEntryId: null,
      });
    } catch (error) {
      // Rechazos operacionales de negocio -> estado REJECTED (NO van a DLQ)
      if (error instanceof ExcessiveSlippageError || error instanceof InsufficientLiquidityError) {
        if (!tx.isTerminal()) {
          tx.reject(error.message);
        }
        await this.#transactionRepo.save(tx);

        this.#logger?.warn('Transacción rechazada por regla de dominio', {
          transactionId: tx.id,
          code: error.code,
          reason: error.message,
          details: error.details,
        });

        return Object.freeze({
          transaction: tx,
          deduplicated: false,
          correlationId,
          dlqEntryId: null,
        });
      }

      // Fallos técnicos irrecuperables -> FAILED_DLQ + persistencia en Dead Letter Queue
      const targetTx =
        typeof error === 'object' &&
        error !== null &&
        '_rolledBackTx' in error &&
        error._rolledBackTx instanceof Transaction
          ? error._rolledBackTx
          : tx;
      return this.#routeToDeadLetterQueue(
        targetTx,
        ctx.rawPayload,
        error,
        correlationId,
        ctx.replayOfDlqId,
      );
    }
  }

  /**
   * Ejecuta la evaluación de riesgo IA bajo CircuitBreaker + RetryPolicy, degradando
   * graciosamente al motor heurístico si `allowHeuristicFallback` está habilitado.
   *
   * @param {Transaction} tx
   * @param {AbortSignal} [signal]
   * @returns {Promise<RiskAssessment>}
   */
  async #evaluateRiskWithResilience(tx, signal) {
    /** @type {import('../ports/index.js').RiskEvaluationInput} */
    const input = Object.freeze({
      transactionId: tx.id,
      idempotencyKey: tx.idempotencyKey.value,
      pair: tx.pair.symbol,
      sourceAmount: tx.sourceAmount.toDecimalString(),
      sourceCurrency: tx.sourceAmount.currency,
      expectedRate: tx.expectedRate,
      metadata: tx.metadata,
    });

    try {
      return await this.#aiRetryPolicy.execute(
        () => this.#aiCircuitBreaker.execute(() => this.#riskProvider.evaluateRisk(input, { signal })),
        { signal },
      );
    } catch (error) {
      if (error instanceof DomainError) {
        throw error;
      }

      if (!this.#allowHeuristicFallback) {
        throw error;
      }

      this.#logger?.warn('Degradando evaluación de riesgo IA a motor heurístico de respaldo', {
        transactionId: tx.id,
        error: error instanceof Error ? error.message : String(error),
        circuitState: this.#aiCircuitBreaker.state,
      });

      return buildHeuristicFallbackRisk(tx, error);
    }
  }

  /**
   * Transiciona la transacción a `FAILED_DLQ`, guarda en ledger (best-effort) y registra
   * el contexto completo + stack trace en la Dead Letter Queue para reprocesamiento posterior.
   * Si proviene de un replay (`replayOfDlqId`), actualiza la entrada existente incrementando
   * `attempts` en lugar de duplicar registros en la DLQ.
   *
   * @param {Transaction} tx
   * @param {Record<string, unknown>} rawPayload
   * @param {unknown} error
   * @param {string} correlationId
   * @param {string} [replayOfDlqId]
   * @returns {Promise<SettlementResult>}
   */
  async #routeToDeadLetterQueue(tx, rawPayload, error, correlationId, replayOfDlqId) {
    const errObj = error instanceof Error ? error : new Error(String(error));
    const errorCode =
      error instanceof DomainError || error instanceof ResilienceError
        ? error.code
        : 'INFRA_UNHANDLED_ERROR';

    if (!tx.isTerminal()) {
      tx.markFailedForDlq(`${errorCode}: ${errObj.message}`);
    }

    // Intentamos persistir el estado FAILED_DLQ en el ledger sin ocultar la escritura en DLQ
    try {
      await this.#transactionRepo.save(tx);
    } catch (saveError) {
      this.#logger?.error('No se pudo persistir estado FAILED_DLQ en el repositorio principal', {
        transactionId: tx.id,
        saveError,
      });
    }

    const failedAt = new Date().toISOString();

    if (replayOfDlqId) {
      const updatedEntry = await this.#dlq.recordReplayFailure(replayOfDlqId, {
        transactionId: tx.id,
        correlationId,
        errorName: errObj.name,
        errorCode,
        errorMessage: errObj.message,
        stack: errObj.stack ?? null,
        failedAt,
      });

      if (updatedEntry) {
        this.#logger?.error('Replay de DLQ fallido; contador de intentos actualizado in-place', {
          dlqEntryId: updatedEntry.id,
          attempts: updatedEntry.attempts,
          transactionId: tx.id,
          idempotencyKey: tx.idempotencyKey.value,
          errorCode,
          errorMessage: errObj.message,
        });

        return Object.freeze({
          transaction: tx,
          deduplicated: false,
          correlationId,
          dlqEntryId: updatedEntry.id,
        });
      }
    }

    const dlqId = `dlq_${randomUUID()}`;
    /** @type {DeadLetterEntry} */
    const dlqEntry = Object.freeze({
      id: dlqId,
      transactionId: tx.id,
      idempotencyKey: tx.idempotencyKey.value,
      correlationId,
      payload: rawPayload,
      errorName: errObj.name,
      errorCode,
      errorMessage: errObj.message,
      stack: errObj.stack ?? null,
      failedAt,
      status: 'PENDING',
      attempts: 1,
    });

    await this.#dlq.enqueue(dlqEntry);

    this.#logger?.error('Transacción enviada a Dead Letter Queue (DLQ)', {
      dlqEntryId: dlqId,
      transactionId: tx.id,
      idempotencyKey: tx.idempotencyKey.value,
      errorCode,
      errorMessage: errObj.message,
    });

    return Object.freeze({
      transaction: tx,
      deduplicated: false,
      correlationId,
      dlqEntryId: dlqId,
    });
  }
}
