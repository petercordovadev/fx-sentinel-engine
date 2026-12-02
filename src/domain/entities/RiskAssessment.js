/**
 * @fileoverview Entidad/Valor de Auditoría `RiskAssessment`.
 *
 * NOTA PEDAGÓGICA DE ARQUITECTURA:
 * Cuando integramos LLMs (Gemini/Claude) en decisiones financieras, el mayor riesgo
 * en producción es el acoplamiento a respuestas no deterministas o sin trazabilidad.
 * `RiskAssessment` actúa como un "contrato de frontera" dentro del dominio:
 * - Valida que el puntaje esté acotado (`0..100`) y que el nivel de riesgo sea coherente.
 * - Exige al menos una justificación explícita (`reasons`) para cumplir estándares
 *   de explicabilidad y auditoría regulatoria.
 * - Registra si provino del LLM o de un motor heurístico de respaldo (`isFallback`)
 *   cuando el Circuit Breaker del proveedor de IA está abierto.
 */

import { InvalidRiskAssessmentError } from '../errors/DomainError.js';

/**
 * Niveles de riesgo reconocidos por el motor de cumplimiento.
 * @readonly
 * @enum {string}
 */
export const RISK_LEVELS = Object.freeze({
  LOW: 'LOW',
  MEDIUM: 'MEDIUM',
  HIGH: 'HIGH',
  CRITICAL: 'CRITICAL',
});

/** @typedef {'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL'} RiskLevel */

const VALID_LEVELS = new Set(Object.values(RISK_LEVELS));

/**
 * Resultado inmutable de la evaluación de riesgo de una transacción FX.
 */
export class RiskAssessment {
  /** @readonly @type {number} */
  score;

  /** @readonly @type {RiskLevel} */
  level;

  /** @readonly @type {readonly string[]} */
  reasons;

  /** @readonly @type {string} */
  provider;

  /** @readonly @type {string} */
  evaluatedAt;

  /** @readonly @type {boolean} */
  isFallback;

  /**
   * @param {{
   *   score: number,
   *   level?: RiskLevel,
   *   reasons: readonly string[],
   *   provider: string,
   *   evaluatedAt?: string,
   *   isFallback?: boolean,
   * }} params
   */
  constructor({ score, level, reasons, provider, evaluatedAt, isFallback = false }) {
    if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 100) {
      throw new InvalidRiskAssessmentError('El score de riesgo debe ser un número entre 0 y 100.', {
        score,
      });
    }

    const normalizedScore = Math.round(score);
    const derivedLevel = level ?? RiskAssessment.levelFromScore(normalizedScore);

    if (!VALID_LEVELS.has(derivedLevel)) {
      throw new InvalidRiskAssessmentError(`Nivel de riesgo desconocido: '${String(derivedLevel)}'.`, {
        level: derivedLevel,
      });
    }

    if (!Array.isArray(reasons) || reasons.length === 0) {
      throw new InvalidRiskAssessmentError(
        'Toda evaluación de riesgo debe incluir al menos una razón auditable (`reasons`).',
      );
    }

    const cleanedReasons = reasons.map((r) => (typeof r === 'string' ? r.trim() : '')).filter(Boolean);
    if (cleanedReasons.length === 0) {
      throw new InvalidRiskAssessmentError('Las razones de riesgo no pueden ser strings vacíos.');
    }

    if (typeof provider !== 'string' || provider.trim().length === 0) {
      throw new InvalidRiskAssessmentError('El proveedor de evaluación (`provider`) es obligatorio.');
    }

    this.score = normalizedScore;
    this.level = /** @type {RiskLevel} */ (derivedLevel);
    this.reasons = Object.freeze(cleanedReasons);
    this.provider = provider.trim();
    this.evaluatedAt = evaluatedAt ?? new Date().toISOString();
    this.isFallback = Boolean(isFallback);

    Object.freeze(this);
  }

  /**
   * Mapeo determinista estándar de puntaje numérico a banda de riesgo.
   * @param {number} score
   * @returns {RiskLevel}
   */
  static levelFromScore(score) {
    if (score >= 85) return 'CRITICAL';
    if (score >= 65) return 'HIGH';
    if (score >= 35) return 'MEDIUM';
    return 'LOW';
  }

  /**
   * Indica si el riesgo bloquea automáticamente la liquidación.
   * @returns {boolean}
   */
  isBlocked() {
    return this.level === 'CRITICAL';
  }

  /**
   * Indica si la operación debe elevarse a revisión manual o alertas de cumplimiento.
   * @returns {boolean}
   */
  requiresManualReview() {
    return this.level === 'HIGH' || this.level === 'CRITICAL';
  }

  /**
   * Evalúa si el puntaje está dentro del umbral automático permitido.
   * @param {number} [maxAcceptableScore=70]
   * @returns {boolean}
   */
  isAcceptable(maxAcceptableScore = 70) {
    return !this.isBlocked() && this.score <= maxAcceptableScore;
  }

  /**
   * @returns {{
   *   score: number,
   *   level: RiskLevel,
   *   reasons: readonly string[],
   *   provider: string,
   *   evaluatedAt: string,
   *   isFallback: boolean,
   * }}
   */
  toJSON() {
    return {
      score: this.score,
      level: this.level,
      reasons: this.reasons,
      provider: this.provider,
      evaluatedAt: this.evaluatedAt,
      isFallback: this.isFallback,
    };
  }
}
