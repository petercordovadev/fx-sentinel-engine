/**
 * @fileoverview Punto de entrada (Barrel Export) de la Capa de Dominio.
 *
 * REGLA HEXAGONAL:
 * Ningún archivo dentro de `src/domain/` puede importar nada de `src/application/`,
 * `src/infrastructure/` ni `src/interfaces/`. El dominio es el núcleo puro del negocio.
 */

export {
  DomainError,
  InvalidMoneyError,
  CurrencyMismatchError,
  InvalidCurrencyPairError,
  InvalidIdempotencyKeyError,
  ExcessiveSlippageError,
  InsufficientLiquidityError,
  InvalidTransactionStateError,
  InvalidRiskAssessmentError,
} from './errors/DomainError.js';

export { Money, CURRENCY_SCALES } from './value-objects/Money.js';
export { CurrencyPair } from './value-objects/CurrencyPair.js';
export { IdempotencyKey } from './value-objects/IdempotencyKey.js';

export { RiskAssessment, RISK_LEVELS } from './entities/RiskAssessment.js';
export { LiquidityPool } from './entities/LiquidityPool.js';
export { Transaction, TRANSACTION_STATUS } from './entities/Transaction.js';

export { SlippagePolicy, SLIPPAGE_VERDICTS } from './services/SlippagePolicy.js';
