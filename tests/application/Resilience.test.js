import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { InvalidMoneyError } from '../../src/domain/index.js';
import {
  getCorrelationId,
  runWithCorrelation,
} from '../../src/infrastructure/observability/CorrelationContext.js';
import { StructuredLogger } from '../../src/infrastructure/observability/StructuredLogger.js';
import {
  CIRCUIT_STATES,
  CircuitBreaker,
  CircuitBreakerOpenError,
  QueueOverflowError,
  RetryPolicy,
  TransientInfrastructureError,
  WorkerPool,
} from '../../src/infrastructure/resilience/index.js';

describe('Observability: AsyncLocalStorage CorrelationContext & StructuredLogger', () => {
  it('mantiene correlationIds aislados entre flujos asíncronos concurrentes intercalados', async () => {
    /** @type {Array<Record<string, unknown>>} */
    const captured = [];
    const logger = new StructuredLogger({
      minLevel: 'debug',
      sink: (line) => captured.push(JSON.parse(line)),
    });

    const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));

    const flowA = runWithCorrelation(
      async () => {
        logger.info('inicio-A', { big: 90071992547409931n });
        await sleep(15);
        assert.equal(getCorrelationId(), 'corr-flow-A');
        logger.info('fin-A');
      },
      { correlationId: 'corr-flow-A', operation: 'FlowA' },
    );

    const flowB = runWithCorrelation(
      async () => {
        logger.info('inicio-B');
        await sleep(5);
        assert.equal(getCorrelationId(), 'corr-flow-B');
        logger.warn('fin-B', { err: new InvalidMoneyError('monto inválido') });
      },
      { correlationId: 'corr-flow-B', operation: 'FlowB' },
    );

    await Promise.all([flowA, flowB]);

    const logsA = captured.filter((l) => l.correlationId === 'corr-flow-A');
    const logsB = captured.filter((l) => l.correlationId === 'corr-flow-B');

    assert.equal(logsA.length, 2);
    assert.equal(logsB.length, 2);
    assert.equal(logsA[0].big, '90071992547409931');
    assert.equal(/** @type {Record<string, unknown>} */ (logsB[1].err).code, 'DOMAIN_INVALID_MONEY');
  });
});

describe('Resilience: RetryPolicy (Exponential Backoff + Jitter)', () => {
  it('reintenta errores transitorios aplicando backoff exponencial con Full Jitter', async () => {
    /** @type {number[]} */
    const recordedDelays = [];
    let attempts = 0;

    const retry = new RetryPolicy({
      maxAttempts: 4,
      baseDelayMs: 100,
      maxDelayMs: 1_000,
      jitter: 'full',
      // randomFn determinista = 0.5 -> delays esperados: 50, 100, 200
      randomFn: () => 0.5,
      sleepFn: async (ms) => {
        recordedDelays.push(ms);
      },
    });

    const value = await retry.execute(async () => {
      attempts += 1;
      if (attempts < 4) {
        throw new TransientInfrastructureError(`timeout intento ${attempts}`);
      }
      return 'OK';
    });

    assert.equal(value, 'OK');
    assert.equal(attempts, 4);
    assert.deepEqual(recordedDelays, [50, 100, 200]);
  });

  it('NO reintenta errores de dominio (DomainError) ni CircuitBreakerOpenError', async () => {
    let attempts = 0;
    const retry = new RetryPolicy({
      maxAttempts: 5,
      sleepFn: async () => {},
    });

    await assert.rejects(
      () =>
        retry.execute(async () => {
          attempts += 1;
          throw new InvalidMoneyError('error determinista de validación');
        }),
      InvalidMoneyError,
    );
    assert.equal(attempts, 1);

    attempts = 0;
    await assert.rejects(
      () =>
        retry.execute(async () => {
          attempts += 1;
          throw new CircuitBreakerOpenError({
            name: 'llm',
            state: 'OPEN',
            nextAttemptAt: new Date().toISOString(),
          });
        }),
      CircuitBreakerOpenError,
    );
    assert.equal(attempts, 1);
  });

  it('respeta AbortSignal cancelando el backoff limpiamente', async () => {
    const controller = new AbortController();
    const retry = new RetryPolicy({
      maxAttempts: 3,
      baseDelayMs: 5_000,
      maxDelayMs: 10_000,
      randomFn: () => 1,
    });

    setTimeout(() => controller.abort(new Error('shutdown-triggered')), 15);

    await assert.rejects(
      () =>
        retry.execute(
          async () => {
            throw new TransientInfrastructureError('network down');
          },
          { signal: controller.signal },
        ),
      /shutdown-triggered/,
    );
  });
});

describe('Resilience: CircuitBreaker (CLOSED -> OPEN -> HALF_OPEN -> CLOSED)', () => {
  it('abre el circuito al alcanzar failureThreshold, falla rápido y se recupera tras cooldown', async () => {
    let fakeNow = 1_000;
    /** @type {Array<{ from: string, to: string }>} */
    const transitions = [];

    const breaker = new CircuitBreaker({
      name: 'gemini-api',
      failureThreshold: 2,
      resetTimeoutMs: 5_000,
      halfOpenMaxAttempts: 1,
      nowFn: () => fakeNow,
      onStateChange: ({ from, to }) => transitions.push({ from, to }),
    });

    // Los DomainError NO disparan el disyuntor
    await assert.rejects(
      () =>
        breaker.execute(async () => {
          throw new InvalidMoneyError('validación de negocio');
        }),
      InvalidMoneyError,
    );
    assert.equal(breaker.state, CIRCUIT_STATES.CLOSED);
    assert.equal(breaker.consecutiveFailures, 0);

    // 2 fallos de infraestructura -> OPEN
    for (let i = 0; i < 2; i += 1) {
      await assert.rejects(
        () =>
          breaker.execute(async () => {
            throw new TransientInfrastructureError('503 Service Unavailable');
          }),
        TransientInfrastructureError,
      );
    }
    assert.equal(breaker.state, CIRCUIT_STATES.OPEN);

    // Mientras está OPEN, falla rápido SIN invocar la operación externa
    let invokedWhileOpen = false;
    await assert.rejects(
      () =>
        breaker.execute(async () => {
          invokedWhileOpen = true;
          return 'should-not-run';
        }),
      (/** @type {unknown} */ err) =>
        err instanceof CircuitBreakerOpenError && err.code === 'INFRA_CIRCUIT_BREAKER_OPEN',
    );
    assert.equal(invokedWhileOpen, false);

    // Avanza el reloj más allá de resetTimeoutMs -> HALF_OPEN
    fakeNow += 5_001;
    assert.equal(breaker.state, CIRCUIT_STATES.HALF_OPEN);

    // Falla la sonda en HALF_OPEN -> vuelve inmediatamente a OPEN
    await assert.rejects(
      () =>
        breaker.execute(async () => {
          throw new TransientInfrastructureError('still failing');
        }),
      TransientInfrastructureError,
    );
    assert.equal(breaker.state, CIRCUIT_STATES.OPEN);

    // Avanza de nuevo el reloj -> HALF_OPEN -> sonda exitosa -> CLOSED
    fakeNow += 5_001;
    const recovered = await breaker.execute(async () => 'RECOVERED');
    assert.equal(recovered, 'RECOVERED');
    assert.equal(breaker.state, CIRCUIT_STATES.CLOSED);
    assert.equal(breaker.consecutiveFailures, 0);

    assert.deepEqual(transitions, [
      { from: 'CLOSED', to: 'OPEN' },
      { from: 'OPEN', to: 'HALF_OPEN' },
      { from: 'HALF_OPEN', to: 'OPEN' },
      { from: 'OPEN', to: 'HALF_OPEN' },
      { from: 'HALF_OPEN', to: 'CLOSED' },
    ]);
  });

  it('mantiene getMetrics() estrictamente read-only sin disparar transiciones ni side-effects', async () => {
    let fakeNow = 10_000;
    /** @type {Array<{ from: string, to: string }>} */
    const transitions = [];

    const breaker = new CircuitBreaker({
      name: 'readonly-metrics',
      failureThreshold: 1,
      resetTimeoutMs: 5_000,
      nowFn: () => fakeNow,
      onStateChange: ({ from, to }) => transitions.push({ from, to }),
    });

    await assert.rejects(
      () =>
        breaker.execute(async () => {
          throw new TransientInfrastructureError('boom');
        }),
      TransientInfrastructureError,
    );
    assert.deepEqual(transitions, [{ from: 'CLOSED', to: 'OPEN' }]);

    // Avanzamos el reloj más allá del cooldown y llamamos getMetrics() varias veces
    fakeNow += 6_000;
    const m1 = breaker.getMetrics();
    const m2 = breaker.getMetrics();
    assert.equal(m1.state, CIRCUIT_STATES.HALF_OPEN);
    assert.equal(m2.state, CIRCUIT_STATES.HALF_OPEN);
    // getMetrics() NO debe haber mutado el estado ni disparado onStateChange
    assert.deepEqual(transitions, [{ from: 'CLOSED', to: 'OPEN' }]);

    // Solo al ejecutar una operación real ocurre la transición OPEN -> HALF_OPEN -> CLOSED
    const val = await breaker.execute(async () => 'ok');
    assert.equal(val, 'ok');
    assert.deepEqual(transitions, [
      { from: 'CLOSED', to: 'OPEN' },
      { from: 'OPEN', to: 'HALF_OPEN' },
      { from: 'HALF_OPEN', to: 'CLOSED' },
    ]);
  });

  it('ignora sondas obsoletas de épocas HALF_OPEN anteriores gracias a #halfOpenEpoch', async () => {
    let fakeNow = 1_000;
    const breaker = new CircuitBreaker({
      name: 'epoch-guard',
      failureThreshold: 1,
      resetTimeoutMs: 5_000,
      halfOpenMaxAttempts: 2,
      nowFn: () => fakeNow,
    });

    // Abrimos el circuito
    await assert.rejects(
      () =>
        breaker.execute(async () => {
          throw new TransientInfrastructureError('initial outage');
        }),
      TransientInfrastructureError,
    );
    assert.equal(breaker.state, CIRCUIT_STATES.OPEN);

    // Época 1 en HALF_OPEN: lanzamos dos sondas P1 (falla rápido) y P2 (lenta/obsoleta)
    fakeNow += 5_001;
    /** @type {(v: string) => void} */
    let resolveStaleProbe = () => {};
    const staleProbePromise = breaker.execute(
      () =>
        new Promise((resolve) => {
          resolveStaleProbe = resolve;
        }),
    );

    await assert.rejects(
      () =>
        breaker.execute(async () => {
          throw new TransientInfrastructureError('probe 1 failed');
        }),
      TransientInfrastructureError,
    );
    assert.equal(breaker.state, CIRCUIT_STATES.OPEN);

    // Época 2 en HALF_OPEN: lanzamos nueva sonda P3 que aún sigue pendiente
    fakeNow += 5_001;
    /** @type {(v: string) => void} */
    let resolveEpoch2ProbeA = () => {};
    const epoch2ProbeA = breaker.execute(
      () =>
        new Promise((resolve) => {
          resolveEpoch2ProbeA = resolve;
        }),
    );

    // Resuelve tardíamente la sonda obsoleta de Época 1: NO debe cerrar el circuito ni alterar Época 2
    resolveStaleProbe('stale-ok');
    assert.equal(await staleProbePromise, 'stale-ok');
    assert.equal(breaker.state, CIRCUIT_STATES.HALF_OPEN);

    // Solo al completar las 2 sondas válidas de Época 2 se cierra el circuito
    const epoch2ProbeB = breaker.execute(async () => 'epoch2-b');
    assert.equal(await epoch2ProbeB, 'epoch2-b');
    assert.equal(breaker.state, CIRCUIT_STATES.HALF_OPEN);

    resolveEpoch2ProbeA('epoch2-a');
    assert.equal(await epoch2ProbeA, 'epoch2-a');
    assert.equal(breaker.state, CIRCUIT_STATES.CLOSED);
  });
});

describe('Resilience: WorkerPool (Concurrencia acotada y Backpressure)', () => {
  it('limita estrictamente la concurrencia activa a maxConcurrency y drena correctamente', async () => {
    const pool = new WorkerPool({ maxConcurrency: 3, maxQueueSize: 50 });
    let activeNow = 0;
    let observedPeak = 0;

    const items = Array.from({ length: 12 }, (_, i) => i + 1);
    const results = await pool.mapSettled(items, async (n) => {
      activeNow += 1;
      if (activeNow > observedPeak) observedPeak = activeNow;
      await new Promise((r) => setTimeout(r, 8));
      activeNow -= 1;
      return n * 10;
    });

    await pool.drain();

    assert.equal(observedPeak <= 3, true, `Pico de concurrencia excedido: ${observedPeak}`);
    assert.equal(observedPeak, 3);
    assert.equal(results.length, 12);
    assert.equal(results[0].status, 'fulfilled');
    assert.equal(results[0].status === 'fulfilled' ? results[0].value : 0, 10);
    assert.equal(results[11].status === 'fulfilled' ? results[11].value : 0, 120);

    const metrics = pool.getMetrics();
    assert.equal(metrics.activeCount, 0);
    assert.equal(metrics.queuedCount, 0);
    assert.equal(metrics.completedCount, 12);
    assert.equal(metrics.peakActiveCount, 3);
  });

  it('aplica backpressure lanzando QueueOverflowError si la cola se llena', async () => {
    const pool = new WorkerPool({ maxConcurrency: 1, maxQueueSize: 1 });
    /** @type {() => void} */
    let releaseFirst = () => {};
    const blocker = new Promise((r) => {
      releaseFirst = () => r(undefined);
    });

    const p1 = pool.execute(async () => {
      await blocker;
      return 1;
    });
    const p2 = pool.execute(async () => 2); // entra en la cola (size 1/1)

    // El tercero excede maxQueueSize -> QueueOverflowError inmediato
    await assert.rejects(
      () => pool.execute(async () => 3),
      (/** @type {unknown} */ err) =>
        err instanceof QueueOverflowError && err.code === 'INFRA_QUEUE_OVERFLOW',
    );

    releaseFirst();
    assert.deepEqual(await Promise.all([p1, p2]), [1, 2]);
  });
});
