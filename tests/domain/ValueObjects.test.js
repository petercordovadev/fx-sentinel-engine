import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  CurrencyPair,
  IdempotencyKey,
  InvalidCurrencyPairError,
  InvalidIdempotencyKeyError,
} from '../../src/domain/index.js';

describe('Value Object: CurrencyPair', () => {
  it('normaliza y parsea pares estándar BASE/QUOTE y BASE-QUOTE', () => {
    const pair1 = CurrencyPair.fromString(' usd/eur ');
    const pair2 = CurrencyPair.fromString('USD-EUR');

    assert.equal(pair1.base, 'USD');
    assert.equal(pair1.quote, 'EUR');
    assert.equal(pair1.symbol, 'USD/EUR');
    assert.equal(pair1.equals(pair2), true);
    assert.equal(Object.isFrozen(pair1), true);
  });

  it('calcula correctamente el par inverso', () => {
    const pair = new CurrencyPair('USD', 'VES');
    const inv = pair.inverse();

    assert.equal(inv.symbol, 'VES/USD');
    assert.equal(inv.inverse().equals(pair), true);
  });

  it('rechaza pares degenerados (USD/USD) y formatos inválidos', () => {
    assert.throws(
      () => new CurrencyPair('USD', 'usd'),
      (/** @type {unknown} */ err) => err instanceof InvalidCurrencyPairError && err.code === 'DOMAIN_INVALID_CURRENCY_PAIR',
    );
    assert.throws(() => CurrencyPair.fromString('USDEUR'), InvalidCurrencyPairError);
    assert.throws(() => CurrencyPair.fromString('USD/EUR/GBP'), InvalidCurrencyPairError);
    assert.throws(() => CurrencyPair.fromString('123/EUR'), InvalidCurrencyPairError);
  });
});

describe('Value Object: IdempotencyKey', () => {
  it('normaliza espacios periféricos y soporta generación UUID', () => {
    const keyA = IdempotencyKey.from('  webhook_evt-001234  ');
    const keyB = IdempotencyKey.from('webhook_evt-001234');
    const generated = IdempotencyKey.generate('fx');

    assert.equal(keyA.equals(keyB), true);
    assert.equal(keyA.value, 'webhook_evt-001234');
    assert.match(generated.value, /^fx_[0-9a-f-]{36}$/);
    assert.equal(Object.isFrozen(keyA), true);
  });

  it('rechaza claves débiles, vacías o con caracteres ilegales', () => {
    assert.throws(
      () => IdempotencyKey.from('short'),
      (/** @type {unknown} */ err) => err instanceof InvalidIdempotencyKeyError && err.code === 'DOMAIN_INVALID_IDEMPOTENCY_KEY',
    );
    assert.throws(() => IdempotencyKey.from('key with spaces'), InvalidIdempotencyKeyError);
    assert.throws(() => IdempotencyKey.from('a'.repeat(129)), InvalidIdempotencyKeyError);
    assert.throws(() => IdempotencyKey.from('evt_12345;DROP TABLE'), InvalidIdempotencyKeyError);
  });
});
