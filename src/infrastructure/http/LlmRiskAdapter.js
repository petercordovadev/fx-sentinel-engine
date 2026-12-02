/**
 * @fileoverview Adaptador de Evaluación de Riesgo IA (`RiskAssessmentPort`).
 * Soporta Google Gemini API, Anthropic Claude API y modo simulado determinista.
 *
 * NOTA PEDAGÓGICA DE ARQUITECTURA:
 * Este adaptador traduce el contrato interno del dominio (`RiskEvaluationInput` -> `RiskAssessment`)
 * hacia/desde los esquemas HTTP propietarios de Gemini o Claude, aplicando parseo
 * defensivo del JSON generado por el LLM para que ninguna "alucinación de formato"
 * rompa las invariantes del dominio.
 */

import { RiskAssessment } from '../../domain/index.js';
import { ResilientHttpClient } from './ResilientHttpClient.js';
import { TransientInfrastructureError } from '../resilience/ResilienceErrors.js';

/**
 * @typedef {import('../../application/ports/index.js').RiskAssessmentPort} RiskAssessmentPort
 * @typedef {import('../../application/ports/index.js').RiskEvaluationInput} RiskEvaluationInput
 */

/**
 * Construye el prompt estructurado que fuerza salida JSON auditable en Gemini/Claude.
 * @param {RiskEvaluationInput} input
 * @returns {string}
 */
function buildRiskPrompt(input) {
  return [
    'You are an institutional FX treasury & AML risk officer.',
    'Evaluate the following settlement transaction and respond ONLY with a valid JSON object:',
    '{"score": <integer 0-100>, "reasons": [<at least one concise audit reason>]}',
    'Scoring guide: 0-34 LOW, 35-64 MEDIUM, 65-84 HIGH, 85-100 CRITICAL (block).',
    `Transaction context: ${JSON.stringify(input)}`,
  ].join('\n');
}

/**
 * Extrae y valida JSON desde texto de respuesta de un LLM (incluso si viene envuelto en ```json).
 * @param {string} rawText
 * @returns {{ score: number, reasons: string[] }}
 */
function parseLlmRiskJson(rawText) {
  const cleaned = rawText
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const parsed = /** @type {Record<string, unknown>} */ (JSON.parse(cleaned));
  if (typeof parsed.score !== 'number' || !Array.isArray(parsed.reasons)) {
    throw new TransientInfrastructureError('El LLM devolvió un esquema JSON inesperado.', {
      details: { rawPreview: cleaned.slice(0, 200) },
    });
  }

  return {
    score: parsed.score,
    reasons: parsed.reasons.map(String),
  };
}

/**
 * Adaptador multi-proveedor para evaluación de riesgo con IA.
 * @implements {RiskAssessmentPort}
 */
export class LlmRiskAdapter {
  /** @readonly @type {'gemini' | 'claude' | 'simulated'} */
  provider;

  /** @readonly @type {string} */
  model;

  /** @type {string | undefined} */
  #apiKey;

  /** @type {ResilientHttpClient} */
  #http;

  /**
   * @param {{
   *   provider?: 'gemini' | 'claude' | 'simulated',
   *   apiKey?: string,
   *   model?: string,
   *   httpClient?: ResilientHttpClient,
   * }} [options={}]
   */
  constructor({ provider = 'simulated', apiKey, model, httpClient } = {}) {
    // Si se pide gemini/claude pero no hay API key configurada, degradamos explícitamente a simulated
    this.provider = provider !== 'simulated' && !apiKey ? 'simulated' : provider;
    this.#apiKey = apiKey;
    this.model =
      model ??
      (this.provider === 'gemini'
        ? 'gemini-2.5-flash'
        : this.provider === 'claude'
          ? 'claude-3-5-sonnet-latest'
          : 'simulated-risk-llm-v1');
    this.#http = httpClient ?? new ResilientHttpClient({ defaultTimeoutMs: 6_000 });
  }

  /**
   * @param {RiskEvaluationInput} input
   * @param {{ signal?: AbortSignal }} [options={}]
   * @returns {Promise<RiskAssessment>}
   */
  async evaluateRisk(input, { signal } = {}) {
    if (this.provider === 'gemini') {
      return this.#evaluateWithGemini(input, signal);
    }
    if (this.provider === 'claude') {
      return this.#evaluateWithClaude(input, signal);
    }
    return this.#evaluateSimulated(input);
  }

  /**
   * @param {RiskEvaluationInput} input
   * @param {AbortSignal} [signal]
   * @returns {Promise<RiskAssessment>}
   */
  async #evaluateWithGemini(input, signal) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.model)}:generateContent`;

    /** @type {{ candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> }} */
    const data = await this.#http.requestJson(url, {
      method: 'POST',
      signal,
      headers: {
        'x-goog-api-key': this.#apiKey ?? '',
      },
      body: {
        contents: [{ parts: [{ text: buildRiskPrompt(input) }] }],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: 'application/json',
        },
      },
    });

    const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) {
      throw new TransientInfrastructureError('Gemini devolvió una respuesta vacía.');
    }

    const parsed = parseLlmRiskJson(text);
    return new RiskAssessment({
      score: parsed.score,
      reasons: parsed.reasons,
      provider: `gemini:${this.model}`,
    });
  }

  /**
   * @param {RiskEvaluationInput} input
   * @param {AbortSignal} [signal]
   * @returns {Promise<RiskAssessment>}
   */
  async #evaluateWithClaude(input, signal) {
    /** @type {{ content?: Array<{ type?: string, text?: string }> }} */
    const data = await this.#http.requestJson('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal,
      headers: {
        'x-api-key': this.#apiKey ?? '',
        'anthropic-version': '2023-06-01',
      },
      body: {
        model: this.model,
        max_tokens: 300,
        temperature: 0.1,
        messages: [{ role: 'user', content: buildRiskPrompt(input) }],
      },
    });

    const text = data.content?.find((block) => block.type === 'text')?.text;
    if (!text) {
      throw new TransientInfrastructureError('Claude devolvió una respuesta vacía.');
    }

    const parsed = parseLlmRiskJson(text);
    return new RiskAssessment({
      score: parsed.score,
      reasons: parsed.reasons,
      provider: `claude:${this.model}`,
    });
  }

  /**
   * Simulador determinista de análisis de riesgo para desarrollo local, demos y CI sin API key.
   * @param {RiskEvaluationInput} input
   * @returns {Promise<RiskAssessment>}
   */
  async #evaluateSimulated(input) {
    let score = 15;
    /** @type {string[]} */
    const reasons = [];

    const amountNum = Number(input.sourceAmount);
    if (amountNum >= 100_000) {
      score += 45;
      reasons.push('Operación de alto volumen (>= 100,000 unidades base).');
    } else if (amountNum >= 25_000) {
      score += 20;
      reasons.push('Operación institucional de volumen medio-alto.');
    } else {
      reasons.push('Volumen nominal dentro del perfil operativo estándar.');
    }

    if (input.pair.includes('VES')) {
      score = Math.min(80, score + 12);
      reasons.push('Par emergente con volatilidad cambiaria elevada.');
    }

    const country = String(input.metadata.country ?? '').toUpperCase();
    if (['KP', 'IR', 'SY'].includes(country)) {
      score = 96;
      reasons.push(`Jurisdicción sancionada detectada en metadatos (${country}).`);
    }

    if (input.metadata.forceHighRisk === true) {
      score = Math.max(score, 92);
      reasons.push('Bandera de cumplimiento `forceHighRisk` activada para prueba.');
    }

    return new RiskAssessment({
      score: Math.min(100, score),
      reasons,
      provider: this.model,
    });
  }
}
