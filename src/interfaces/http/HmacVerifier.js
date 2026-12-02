/**
 * @fileoverview Verificación criptográfica de firmas de Webhooks (HMAC-SHA256 estilo Standard Webhooks)
 * y tokens de API con comparación en tiempo constante y defensa contra Replay Attacks.
 *
 * NOTA PEDAGÓGICA DE ARQUITECTURA:
 * ¿Por qué NUNCA validar firmas criptográficas con `receivedSig === expectedSig`?
 * El operador `===` compara byte a byte y retorna `false` en la primera diferencia.
 * Un atacante puede medir tiempos de respuesta en microsegundos (*Timing Attack*)
 * para adivinar la firma válida byte por byte sin conocer el secreto compartido.
 *
 * Solución estándar de seguridad bancaria (Standard Webhooks):
 * 1. Firmar los metadatos críticos junto a los **bytes crudos exactos** del cuerpo HTTP:
 *    - Webhooks individuales: `${idempotencyKey}.${timestamp}.${rawBody}`
 *    - Webhooks batch (sin header único): `${timestamp}.${rawBody}`
 *    Esto impide reenviar un cuerpo válido con una nueva `X-Idempotency-Key` (multi-spend).
 * 2. Exigir `X-Sentinel-Timestamp` dentro de una ventana máxima (`maxAgeSeconds = 300s`).
 * 3. Comparar digests usando `crypto.timingSafeEqual()` (tiempo constante).
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

const SIGNATURE_PREFIX = 'sha256=';

/**
 * Compara dos tokens/secretos en tiempo constante sin filtrar su longitud.
 *
 * @param {string | undefined | null} provided
 * @param {string | undefined | null} expected
 * @returns {boolean}
 */
export function timingSafeTokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') {
    return false;
  }
  if (provided.length === 0 || expected.length === 0) {
    return false;
  }
  const providedDigest = createHash('sha256').update(provided, 'utf8').digest();
  const expectedDigest = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

/**
 * Genera el valor de cabecera `X-Sentinel-Signature` (`sha256=<hex>`) para un payload crudo.
 *
 * Formato firmado:
 * - Con `idempotencyKey`: `${idempotencyKey}.${timestamp}.${rawBody}`
 * - Sin `idempotencyKey` (batch): `${timestamp}.${rawBody}`
 *
 * @param {Buffer | string} rawBody
 * @param {string} secret
 * @param {{ timestamp: string, idempotencyKey?: string }} options
 * @returns {string}
 */
export function signWebhookPayload(rawBody, secret, options) {
  if (!options || typeof options.timestamp !== 'string' || options.timestamp.trim().length === 0) {
    throw new TypeError('`options.timestamp` es obligatorio para firmar un webhook.');
  }

  const trimmedTs = options.timestamp.trim();
  const trimmedKey =
    typeof options.idempotencyKey === 'string' && options.idempotencyKey.trim().length > 0
      ? options.idempotencyKey.trim()
      : undefined;

  const hmac = createHmac('sha256', secret);
  if (trimmedKey !== undefined) {
    hmac.update(`${trimmedKey}.${trimmedTs}.`);
  } else {
    hmac.update(`${trimmedTs}.`);
  }
  hmac.update(rawBody);
  return `${SIGNATURE_PREFIX}${hmac.digest('hex')}`;
}

/**
 * Valida la firma HMAC-SHA256 de un webhook entrante en tiempo constante.
 * `timestampHeader` es siempre obligatorio (ventana anti-replay de 300s por defecto).
 * Cuando `requireIdempotencyKey` es `true`, `idempotencyKeyHeader` es obligatorio y forma
 * parte del payload firmado (`${idempotencyKey}.${timestamp}.${rawBody}`).
 *
 * @param {{
 *   rawBody: Buffer,
 *   signatureHeader: string | undefined,
 *   secret: string,
 *   timestampHeader: string | undefined,
 *   idempotencyKeyHeader?: string | undefined,
 *   requireIdempotencyKey?: boolean,
 *   maxAgeSeconds?: number,
 *   nowSeconds?: number,
 * }} params
 * @returns {{ valid: true } | { valid: false, reason: string }}
 */
export function verifyWebhookSignature({
  rawBody,
  signatureHeader,
  secret,
  timestampHeader,
  idempotencyKeyHeader,
  requireIdempotencyKey = false,
  maxAgeSeconds = 300,
  nowSeconds = Math.floor(Date.now() / 1000),
}) {
  if (!secret || secret.trim().length === 0) {
    return { valid: false, reason: 'Secreto HMAC no configurado en el servidor.' };
  }

  if (typeof signatureHeader !== 'string' || !signatureHeader.startsWith(SIGNATURE_PREFIX)) {
    return {
      valid: false,
      reason: 'Cabecera X-Sentinel-Signature ausente o sin prefijo sha256=.',
    };
  }

  if (typeof timestampHeader !== 'string' || timestampHeader.trim().length === 0) {
    return {
      valid: false,
      reason: 'Cabecera X-Sentinel-Timestamp obligatoria ausente.',
    };
  }

  const trimmedTs = timestampHeader.trim();
  if (!/^\d+$/.test(trimmedTs)) {
    return {
      valid: false,
      reason: 'Cabecera X-Sentinel-Timestamp debe ser un entero Unix en segundos.',
    };
  }

  const parsedTs = Number(trimmedTs);
  if (!Number.isSafeInteger(parsedTs) || Math.abs(nowSeconds - parsedTs) > maxAgeSeconds) {
    return {
      valid: false,
      reason: `Timestamp de webhook expirado o fuera de ventana (${maxAgeSeconds}s).`,
    };
  }

  const normalizedIdemKey =
    typeof idempotencyKeyHeader === 'string' && idempotencyKeyHeader.trim().length > 0
      ? idempotencyKeyHeader.trim()
      : undefined;

  if (requireIdempotencyKey && normalizedIdemKey === undefined) {
    return {
      valid: false,
      reason: 'Cabecera X-Idempotency-Key obligatoria ausente.',
    };
  }

  const receivedHex = signatureHeader.slice(SIGNATURE_PREFIX.length).trim();
  if (!/^[0-9a-fA-F]{64}$/.test(receivedHex)) {
    return { valid: false, reason: 'Formato hexadecimal de firma SHA-256 inválido.' };
  }

  const expectedFull = signWebhookPayload(rawBody, secret, {
    timestamp: trimmedTs,
    ...(normalizedIdemKey !== undefined ? { idempotencyKey: normalizedIdemKey } : {}),
  });
  const expectedHex = expectedFull.slice(SIGNATURE_PREFIX.length);

  const receivedBuf = Buffer.from(receivedHex, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');

  if (receivedBuf.length !== expectedBuf.length) {
    return { valid: false, reason: 'Longitud de digest HMAC incompatible.' };
  }

  if (!timingSafeEqual(receivedBuf, expectedBuf)) {
    return { valid: false, reason: 'Firma HMAC-SHA256 inválida.' };
  }

  return { valid: true };
}
