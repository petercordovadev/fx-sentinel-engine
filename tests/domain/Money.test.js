import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  CurrencyMismatchError,
  InvalidMoneyError,
  Money,
} from '../../src/domain/index.js';

describe('Value Object: Money', () => {
  it('elimina errores de punto flotante IEEE-754 (0.10 + 0.20 === 0.30 exacto)', () => {
    const a = Money.fromDecimal('0.1', 'USD');
    const b = Money.fromDecimal('0.2', 'USD');
    const sum = a.add(b);

    assert.equal(sum.minorUnits, 30n);
    assert.equal(sum.toDecimalString(), '0.30');
    assert.equal(sum.equals(Money.fromDecimal('0.30', 'USD')), true);
  });

  it('soporta escalas decimales específicas por divisa (USD=2, JPY=0, BHD=3, USDC=6)', () => {
    const usd = Money.fromDecimal('150.5', 'usd');
    const jpy = Money.fromDecimal('1000', 'JPY');
    const bhd = Money.fromDecimal('12.345', 'BHD');
    const usdc = Money.fromDecimal('1.000001', 'USDC');

    assert.equal(usd.toString(), '150.50 USD');
    assert.equal(jpy.toString(), '1000 JPY');
    assert.equal(bhd.toString(), '12.345 BHD');
    assert.equal(usdc.toString(), '1.000001 USDC');
  });

  it('maneja montos institucionales que superan Number.MAX_SAFE_INTEGER con BigInt exacto', () => {
    const hugeA = Money.fromMinorUnits(90_071_992_547_409_930_000n, 'USD');
    const hugeB = Money.fromMinorUnits(1n, 'USD');
    const result = hugeA.add(hugeB);

    assert.equal(result.minorUnits, 90_071_992_547_409_930_001n);
    assert.equal(result.toDecimalString(), '900719925474099300.01');
  });

  it('rechaza precisión decimal excesiva para evitar truncamiento silencioso', () => {
    assert.throws(
      () => Money.fromDecimal('10.123', 'USD'),
      (/** @type {unknown} */ err) => err instanceof InvalidMoneyError && err.code === 'DOMAIN_INVALID_MONEY',
    );
    assert.throws(
      () => Money.fromDecimal('100.5', 'JPY'),
      InvalidMoneyError,
    );
  });

  it('rechaza valores no finitos o mal formados', () => {
    assert.throws(() => Money.fromDecimal(Number.NaN, 'USD'), InvalidMoneyError);
    assert.throws(() => Money.fromDecimal(Number.POSITIVE_INFINITY, 'USD'), InvalidMoneyError);
    assert.throws(() => Money.fromDecimal('12.34.56', 'USD'), InvalidMoneyError);
    assert.throws(() => Money.fromDecimal('10', 'US'), InvalidMoneyError);
  });

  it('impide sumar, restar o comparar divisas incompatibles', () => {
    const usd = Money.fromDecimal('100.00', 'USD');
    const eur = Money.fromDecimal('100.00', 'EUR');

    assert.throws(
      () => usd.add(eur),
      (/** @type {unknown} */ err) => err instanceof CurrencyMismatchError && err.code === 'DOMAIN_CURRENCY_MISMATCH',
    );
    assert.throws(() => usd.subtract(eur), CurrencyMismatchError);
    assert.throws(() => usd.compareTo(eur), CurrencyMismatchError);
  });

  it('aplica Redondeo Bancario (Round Half-to-Even) al convertir con tasas FX', () => {
    // 0.01 USD * 0.5 = 0.005 EUR -> empate exacto entre 0.00 (par) y 0.01 (impar) => 0.00 EUR
    const tieToZero = Money.fromDecimal('0.01', 'USD').convertWithRate('0.5', 'EUR');
    assert.equal(tieToZero.toDecimalString(), '0.00');

    // 0.03 USD * 0.5 = 0.015 EUR -> empate exacto entre 0.01 (impar) y 0.02 (par) => 0.02 EUR
    const tieToTwo = Money.fromDecimal('0.03', 'USD').convertWithRate('0.5', 'EUR');
    assert.equal(tieToTwo.toDecimalString(), '0.02');

    // 0.05 USD * 0.5 = 0.025 EUR -> empate exacto entre 0.02 (par) y 0.03 (impar) => 0.02 EUR
    const tieStaysTwo = Money.fromDecimal('0.05', 'USD').convertWithRate('0.5', 'EUR');
    assert.equal(tieStaysTwo.toDecimalString(), '0.02');

    // Conversión entre escalas distintas: 100.00 USD -> JPY (escala 0) a 154.35
    const usdToJpy = Money.fromDecimal('100.00', 'USD').convertWithRate(154.35, 'JPY');
    assert.equal(usdToJpy.toString(), '15435 JPY');
  });

  it('calcula correctamente porcentajes en basis points (bps)', () => {
    const principal = Money.fromDecimal('10000.00', 'USD');
    const fee = principal.multiplyByBps(25); // 25 bps = 0.25% = 25.00 USD
    assert.equal(fee.toString(), '25.00 USD');
  });

  it('es inmutable y serializable a JSON sin errores de BigInt', () => {
    const money = Money.fromDecimal('42.75', 'USD');
    assert.equal(Object.isFrozen(money), true);

    const serialized = JSON.parse(JSON.stringify(money));
    assert.deepEqual(serialized, {
      minorUnits: '4275',
      currency: 'USD',
      scale: 2,
      amount: '42.75',
    });
  });
});
