import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  CurrencyMismatchError,
  CurrencyPair,
  ExcessiveSlippageError,
  Money,
  SLIPPAGE_VERDICTS,
  SlippagePolicy,
} from '../../src/domain/index.js';

describe('Domain Service: SlippagePolicy', () => {
  const pair = CurrencyPair.fromString('USD/EUR');
  const sourceAmount = Money.fromDecimal('10000.00', 'USD');
  const policy = new SlippagePolicy({
    maxSlippageBps: 50,
    autoHedgeThresholdBps: 20,
  });

  it('calcula correctamente basis points para slippage cero, adverso y favorable', () => {
    assert.equal(SlippagePolicy.calculateSlippageBps(1.0, 1.0), 0);
    // Caída de 0.50% => +50 bps adverso
    assert.equal(SlippagePolicy.calculateSlippageBps(1.0, 0.995), 50);
    // Mejora de 0.30% => -30 bps favorable
    assert.equal(SlippagePolicy.calculateSlippageBps(1.0, 1.003), -30);
  });

  it('aprueba sin hedge cuando el slippage está dentro del umbral normal o es favorable', () => {
    const withinNormal = policy.evaluate({
      pair,
      sourceAmount,
      expectedRate: 0.92,
      executedRate: 0.91816, // exactamente 20 bps adverso (límite exacto inclusive)
    });

    assert.equal(withinNormal.verdict, SLIPPAGE_VERDICTS.APPROVED);
    assert.equal(withinNormal.slippageBps, 20);
    assert.equal(withinNormal.hedgeBuffer.isZero(), true);

    const favorable = policy.evaluate({
      pair,
      sourceAmount,
      expectedRate: 0.92,
      executedRate: 0.935, // favorable (-163.04 bps)
    });

    assert.equal(favorable.verdict, SLIPPAGE_VERDICTS.APPROVED);
    assert.equal(favorable.isAdverse, false);
    assert.equal(favorable.varianceAmount.isPositive(), true);
    assert.equal(favorable.hedgeBuffer.isZero(), true);
  });

  it('aprueba con hedge automático entre autoHedgeThresholdBps y maxSlippageBps', () => {
    // 10000 USD a 1.0000 -> 10000.00 EUR esperados; ejecutado a 0.9965 -> 9965.00 EUR (35 bps adverso)
    const evaluation = policy.evaluate({
      pair,
      sourceAmount,
      expectedRate: 1.0,
      executedRate: 0.9965,
    });

    assert.equal(evaluation.verdict, SLIPPAGE_VERDICTS.APPROVED_WITH_HEDGE);
    assert.equal(evaluation.slippageBps, 35);
    assert.equal(evaluation.expectedOutput.toString(), '10000.00 EUR');
    assert.equal(evaluation.executedOutput.toString(), '9965.00 EUR');
    assert.equal(evaluation.varianceAmount.toString(), '-35.00 EUR');
    assert.equal(evaluation.hedgeBuffer.toString(), '35.00 EUR');
  });

  it('rechaza y lanza ExcessiveSlippageError cuando supera maxSlippageBps', () => {
    // 51 bps adverso (> 50 bps máximo)
    assert.throws(
      () =>
        policy.assertWithinLimits({
          pair,
          sourceAmount,
          expectedRate: 1.0,
          executedRate: 0.9949,
        }),
      (/** @type {unknown} */ err) => {
        assert.ok(err instanceof ExcessiveSlippageError);
        assert.equal(err.code, 'DOMAIN_EXCESSIVE_SLIPPAGE');
        assert.equal(err.details.slippageBps, 51);
        assert.equal(err.details.maxAllowedBps, 50);
        assert.equal(err.details.pair, 'USD/EUR');
        return true;
      },
    );
  });

  it('lanza CurrencyMismatchError si sourceAmount no coincide con la divisa base del par', () => {
    assert.throws(
      () =>
        policy.evaluate({
          pair,
          sourceAmount: Money.fromDecimal('500.00', 'EUR'),
          expectedRate: 0.92,
          executedRate: 0.92,
        }),
      CurrencyMismatchError,
    );
  });
});
