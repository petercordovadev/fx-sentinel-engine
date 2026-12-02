import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  CurrencyMismatchError,
  CurrencyPair,
  IdempotencyKey,
  InsufficientLiquidityError,
  InvalidRiskAssessmentError,
  InvalidTransactionStateError,
  LiquidityPool,
  Money,
  RISK_LEVELS,
  RiskAssessment,
  TRANSACTION_STATUS,
  Transaction,
} from '../../src/domain/index.js';

describe('Domain Entity: RiskAssessment', () => {
  it('deriva correctamente la banda de riesgo y expone predicados de negocio', () => {
    const low = new RiskAssessment({
      score: 18,
      reasons: ['Contraparte verificada y volumen habitual'],
      provider: 'gemini-2.5-flash',
    });
    const critical = new RiskAssessment({
      score: 92,
      reasons: ['Patrón anómalo de fraccionamiento en ventana de 60s'],
      provider: 'claude-3.5-sonnet',
    });

    assert.equal(low.level, RISK_LEVELS.LOW);
    assert.equal(low.isAcceptable(), true);
    assert.equal(low.isBlocked(), false);
    assert.equal(low.requiresManualReview(), false);

    assert.equal(critical.level, RISK_LEVELS.CRITICAL);
    assert.equal(critical.isBlocked(), true);
    assert.equal(critical.isAcceptable(), false);
    assert.equal(critical.requiresManualReview(), true);
    assert.equal(Object.isFrozen(critical), true);
  });

  it('rechaza puntajes fuera de rango o evaluaciones sin razones auditables', () => {
    assert.throws(
      () => new RiskAssessment({ score: 105, reasons: ['x'], provider: 'gemini' }),
      InvalidRiskAssessmentError,
    );
    assert.throws(
      () => new RiskAssessment({ score: 10, reasons: [], provider: 'gemini' }),
      InvalidRiskAssessmentError,
    );
  });
});

describe('Domain Entity: LiquidityPool', () => {
  it('ejecuta reserva en dos fases (reserve -> commit / release) manteniendo invariantes', () => {
    const pool = new LiquidityPool({
      id: 'pool-eur-main',
      available: Money.fromDecimal('50000.00', 'EUR'),
    });

    const reserveAmount = Money.fromDecimal('10000.00', 'EUR');
    assert.equal(pool.canReserve(reserveAmount), true);

    pool.reserve(reserveAmount);
    assert.equal(pool.available.toString(), '40000.00 EUR');
    assert.equal(pool.reserved.toString(), '10000.00 EUR');
    assert.equal(pool.totalLiquidity().toString(), '50000.00 EUR');
    assert.equal(pool.utilizationRatio(), 0.2);

    // Commit consume definitivamente los fondos reservados
    pool.commitReservation(Money.fromDecimal('6000.00', 'EUR'));
    assert.equal(pool.reserved.toString(), '4000.00 EUR');
    assert.equal(pool.totalLiquidity().toString(), '44000.00 EUR');

    // Release devuelve el resto a available
    pool.releaseReservation(Money.fromDecimal('4000.00', 'EUR'));
    assert.equal(pool.available.toString(), '44000.00 EUR');
    assert.equal(pool.reserved.toString(), '0.00 EUR');
  });

  it('impide sobregiros y mezcla de divisas', () => {
    const pool = new LiquidityPool({
      id: 'pool-usd-main',
      available: Money.fromDecimal('1000.00', 'USD'),
    });

    assert.throws(
      () => pool.reserve(Money.fromDecimal('1000.01', 'USD')),
      (/** @type {unknown} */ err) =>
        err instanceof InsufficientLiquidityError && err.code === 'DOMAIN_INSUFFICIENT_LIQUIDITY',
    );
    assert.throws(
      () => pool.reserve(Money.fromDecimal('100.00', 'EUR')),
      CurrencyMismatchError,
    );
  });
});

describe('Domain Aggregate: Transaction (FSM & Audit Trail)', () => {
  const createSampleTx = () =>
    new Transaction({
      idempotencyKey: IdempotencyKey.from('idem_test_0001'),
      pair: CurrencyPair.fromString('USD/EUR'),
      sourceAmount: Money.fromDecimal('1000.00', 'USD'),
      expectedRate: 0.92,
      metadata: { clientId: 'corp-42' },
    });

  it('completa el ciclo PENDING -> RISK_EVALUATED -> SETTLED con historial inmutable', () => {
    const tx = createSampleTx();
    assert.equal(tx.status, TRANSACTION_STATUS.PENDING);
    assert.equal(tx.isTerminal(), false);

    tx.applyRiskAssessment(
      new RiskAssessment({
        score: 22,
        reasons: ['Riesgo nominal dentro de parámetros'],
        provider: 'gemini-2.5-flash',
      }),
    );
    assert.equal(tx.status, TRANSACTION_STATUS.RISK_EVALUATED);

    tx.settle({
      executedRate: 0.919,
      settledAmount: Money.fromDecimal('919.00', 'EUR'),
      slippageBps: 10.87,
    });

    assert.equal(tx.status, TRANSACTION_STATUS.SETTLED);
    assert.equal(tx.isTerminal(), true);
    assert.equal(tx.settledAmount?.toString(), '919.00 EUR');
    assert.equal(tx.history.length, 3);
    assert.equal(Object.isFrozen(tx.history), true);

    // Round-trip de serialización y rehidratación para persistencia
    const rehydrated = Transaction.rehydrate(tx.toJSON());
    assert.equal(rehydrated.id, tx.id);
    assert.equal(rehydrated.status, TRANSACTION_STATUS.SETTLED);
    assert.equal(rehydrated.settledAmount?.equals(Money.fromDecimal('919.00', 'EUR')), true);
    assert.equal(rehydrated.history.length, 3);
  });

  it('prohíbe liquidar una transacción sin evaluación de riesgo previa', () => {
    const tx = createSampleTx();

    assert.throws(
      () =>
        tx.settle({
          executedRate: 0.92,
          settledAmount: Money.fromDecimal('920.00', 'EUR'),
          slippageBps: 0,
        }),
      (/** @type {unknown} */ err) =>
        err instanceof InvalidTransactionStateError && err.code === 'DOMAIN_INVALID_TRANSACTION_STATE',
    );
  });

  it('auto-rechaza si la evaluación de riesgo es CRITICAL e impide mutaciones posteriores', () => {
    const tx = createSampleTx();

    tx.applyRiskAssessment(
      new RiskAssessment({
        score: 95,
        reasons: ['Sanción detectada en jurisdicción de destino'],
        provider: 'claude-3.5-sonnet',
      }),
    );

    assert.equal(tx.status, TRANSACTION_STATUS.REJECTED);
    assert.equal(tx.isTerminal(), true);
    assert.match(tx.failureReason ?? '', /CRITICAL/);

    assert.throws(
      () =>
        tx.settle({
          executedRate: 0.92,
          settledAmount: Money.fromDecimal('920.00', 'EUR'),
          slippageBps: 0,
        }),
      InvalidTransactionStateError,
    );
    assert.throws(() => tx.markFailedForDlq('error tardío'), InvalidTransactionStateError);
  });

  it('permite enrutar a FAILED_DLQ ante fallos técnicos irrecuperables', () => {
    const tx = createSampleTx();
    tx.markFailedForDlq('CircuitBreaker abierto en proveedor de tasas FX tras 3 reintentos');

    assert.equal(tx.status, TRANSACTION_STATUS.FAILED_DLQ);
    assert.equal(tx.isTerminal(), true);
    assert.equal(tx.history.at(-1)?.to, TRANSACTION_STATUS.FAILED_DLQ);
  });
});
