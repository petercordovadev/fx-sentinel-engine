/**
 * @fileoverview Servidor HTTP nativo (`node:http`) para ingesta de Webhooks FX
 * con firma HMAC-SHA256, propagación de `correlationId` y **Graceful Shutdown**.
 *
 * NOTA PEDAGÓGICA DE ARQUITECTURA:
 * ¿Por qué implementar Graceful Shutdown en microservicios financieros?
 * En Kubernetes/Docker, un despliegue o escalado envía `SIGTERM` al contenedor.
 * Si el proceso muere instantáneamente (`process.exit(0)`), una liquidación a mitad
 * de camino entre reservar liquidez y confirmar en SQLite queda interrumpida y el
 * cliente recibe `ECONNRESET`.
 *
 * Secuencia de apagado limpio implementada aquí:
 * 1. Activar bandera `#isShuttingDown` -> `/health` responde `503` (el Load Balancer
 *    deja de enviar tráfico nuevo inmediatamente) y nuevas peticiones reciben `503`.
 * 2. `server.close()` deja de aceptar nuevas conexiones TCP, manteniendo vivas las activas.
 * 3. `processSettlementUseCase.drain()` espera a que terminen todos los workers en vuelo.
 * 4. Se cierran recursos de infraestructura (`SqliteLedgerStore.close()`) y sockets remanentes.
 */

import http from 'node:http';
import { DomainError, TRANSACTION_STATUS } from '../../domain/index.js';
import {
  getCorrelationId,
  runWithCorrelation,
} from '../../infrastructure/observability/CorrelationContext.js';
import { QueueOverflowError } from '../../infrastructure/resilience/index.js';
import { timingSafeTokenEqual, verifyWebhookSignature } from './HmacVerifier.js';

const DEFAULT_MAX_BODY_BYTES = 1_048_576; // 1 MiB anti-DoS

/**
 * Extrae credenciales Bearer o X-API-Key de los encabezados HTTP.
 * @param {http.IncomingMessage} req
 * @returns {string | null}
 */
function extractApiToken(req) {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (match && match[1].trim().length > 0) {
      return match[1].trim();
    }
  }
  const apiKeyHeader = req.headers['x-api-key'];
  if (typeof apiKeyHeader === 'string' && apiKeyHeader.trim().length > 0) {
    return apiKeyHeader.trim();
  }
  return null;
}

/**
 * Lee el cuerpo completo de una petición HTTP respetando un límite máximo de bytes.
 * No destruye el socket prematuramente ante 413 (permite flush completo de la respuesta)
 * y rechaza limpiamente si el cliente cierra o aborta la conexión a mitad del stream.
 * @param {http.IncomingMessage} req
 * @param {number} maxBytes
 * @returns {Promise<Buffer>}
 */
function readRawBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const declaredLength = Number(req.headers['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      req.pause();
      reject(
        Object.assign(new Error(`Payload excede el límite máximo de ${maxBytes} bytes.`), {
          statusCode: 413,
          closeConnection: true,
        }),
      );
      return;
    }

    /** @type {Buffer[]} */
    const chunks = [];
    let totalBytes = 0;
    let ended = false;
    let settled = false;

    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
      req.off('close', onClose);
    };

    /** @param {Buffer} result */
    const finishResolve = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    /** @param {Error} err */
    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    /** @param {Buffer} chunk */
    const onData = (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        req.pause();
        finishReject(
          Object.assign(new Error(`Payload excede el límite máximo de ${maxBytes} bytes.`), {
            statusCode: 413,
            closeConnection: true,
          }),
        );
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = () => {
      ended = true;
      finishResolve(Buffer.concat(chunks));
    };

    /** @param {Error} err */
    const onError = (err) => {
      finishReject(err);
    };

    const onAborted = () => {
      finishReject(
        Object.assign(new Error('Conexión abortada por el cliente durante la lectura del cuerpo.'), {
          statusCode: 400,
          clientAborted: true,
        }),
      );
    };

    const onClose = () => {
      if (!ended && !req.complete) {
        finishReject(
          Object.assign(new Error('Conexión cerrada abruptamente por el cliente.'), {
            statusCode: 400,
            clientAborted: true,
          }),
        );
      }
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
    req.on('close', onClose);
  });
}

/**
 * Envía una respuesta JSON estandarizada incluyendo siempre `X-Correlation-Id`.
 * @param {http.ServerResponse} res
 * @param {number} statusCode
 * @param {unknown} payload
 * @param {Record<string, string>} [extraHeaders={}]
 */
function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(body)),
    'X-Correlation-Id': getCorrelationId(),
    ...extraHeaders,
  });
  res.end(body);
}

/**
 * Servidor HTTP de webhooks y auditoría operativa.
 */
export class WebhookServer {
  /** @type {http.Server} */
  #server;

  /** @type {string} */
  #host;

  /** @type {number} */
  #port;

  /** @type {string} */
  #hmacSecret;

  /** @type {string} */
  #apiAuthToken;

  /** @type {number} */
  #maxBodyBytes;

  /** @type {import('../../application/use-cases/ProcessSettlementUseCase.js').ProcessSettlementUseCase} */
  #processSettlementUseCase;

  /** @type {import('../../application/use-cases/EvaluateSlippageUseCase.js').EvaluateSlippageUseCase} */
  #evaluateSlippageUseCase;

  /** @type {import('../../application/ports/index.js').TransactionRepositoryPort} */
  #transactionRepo;

  /** @type {import('../../application/ports/index.js').LiquidityPoolRepositoryPort} */
  #liquidityPoolRepo;

  /** @type {import('../../application/ports/index.js').DeadLetterQueuePort} */
  #dlq;

  /** @type {import('../../application/ports/index.js').LoggerPort} */
  #logger;

  /** @type {string} */
  #storageDriver;

  /** @type {(() => Promise<void>) | undefined} */
  #onShutdown;

  /** @type {Set<import('node:net').Socket>} */
  #activeSockets = new Set();

  /** @type {boolean} */
  #isShuttingDown = false;

  /**
   * @param {{
   *   host?: string,
   *   port?: number,
   *   hmacSecret: string,
   *   apiAuthToken: string,
   *   maxBodyBytes?: number,
   *   storageDriver: string,
   *   processSettlementUseCase: import('../../application/use-cases/ProcessSettlementUseCase.js').ProcessSettlementUseCase,
   *   evaluateSlippageUseCase: import('../../application/use-cases/EvaluateSlippageUseCase.js').EvaluateSlippageUseCase,
   *   transactionRepo: import('../../application/ports/index.js').TransactionRepositoryPort,
   *   liquidityPoolRepo: import('../../application/ports/index.js').LiquidityPoolRepositoryPort,
   *   dlq: import('../../application/ports/index.js').DeadLetterQueuePort,
   *   logger: import('../../application/ports/index.js').LoggerPort,
   *   onShutdown?: () => Promise<void>,
   * }} deps
   */
  constructor({
    host = '0.0.0.0',
    port = 3100,
    hmacSecret,
    apiAuthToken,
    maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
    storageDriver,
    processSettlementUseCase,
    evaluateSlippageUseCase,
    transactionRepo,
    liquidityPoolRepo,
    dlq,
    logger,
    onShutdown,
  }) {
    this.#host = host;
    this.#port = port;
    this.#hmacSecret = hmacSecret;
    this.#apiAuthToken = apiAuthToken;
    this.#maxBodyBytes = maxBodyBytes;
    this.#storageDriver = storageDriver;
    this.#processSettlementUseCase = processSettlementUseCase;
    this.#evaluateSlippageUseCase = evaluateSlippageUseCase;
    this.#transactionRepo = transactionRepo;
    this.#liquidityPoolRepo = liquidityPoolRepo;
    this.#dlq = dlq;
    this.#logger = logger;
    this.#onShutdown = onShutdown;

    this.#server = http.createServer((req, res) => {
      this.#handleRequest(req, res).catch((err) => {
        this.#logger.error('Error no controlado en handler HTTP', { error: err });
        if (!res.headersSent) {
          sendJson(res, 500, { error: 'INTERNAL_SERVER_ERROR', message: 'Error interno del servidor.' });
        } else if (!res.writableEnded) {
          res.end();
        }
      });
    });

    this.#server.on('connection', (socket) => {
      this.#activeSockets.add(socket);
      socket.on('close', () => this.#activeSockets.delete(socket));
    });
  }

  /**
   * Inicia la escucha HTTP y devuelve la dirección efectiva asignada (soporta `port: 0`).
   * @returns {Promise<{ host: string, port: number, url: string }>}
   */
  start() {
    return new Promise((resolve, reject) => {
      this.#server.once('error', reject);
      this.#server.listen(this.#port, this.#host, () => {
        this.#server.off('error', reject);
        const addr = this.#server.address();
        const resolvedPort = typeof addr === 'object' && addr ? addr.port : this.#port;
        const resolvedHost = this.#host === '0.0.0.0' ? '127.0.0.1' : this.#host;
        const url = `http://${resolvedHost}:${resolvedPort}`;

        this.#logger.info('Servidor HTTP fx-sentinel-engine escuchando', {
          host: this.#host,
          port: resolvedPort,
          storageDriver: this.#storageDriver,
        });

        resolve({ host: this.#host, port: resolvedPort, url });
      });
    });
  }

  /**
   * Ejecuta Graceful Shutdown drenando conexiones HTTP, WorkerPool y cerrando persistencia.
   * @param {{ timeoutMs?: number }} [options={}]
   * @returns {Promise<void>}
   */
  async stop({ timeoutMs = 10_000 } = {}) {
    if (this.#isShuttingDown) return;
    this.#isShuttingDown = true;

    this.#logger.warn('Iniciando Graceful Shutdown del servidor HTTP', {
      activeSockets: this.#activeSockets.size,
      timeoutMs,
    });

    const closeServerPromise = new Promise((resolve) => {
      this.#server.close(() => resolve(undefined));
      if (typeof this.#server.closeIdleConnections === 'function') {
        this.#server.closeIdleConnections();
      }
    });

    const timeoutGuard = setTimeout(() => {
      this.#logger.warn('Timeout de Graceful Shutdown alcanzado; cerrando sockets remanentes', {
        remainingSockets: this.#activeSockets.size,
      });
      for (const socket of this.#activeSockets) {
        socket.destroy();
      }
    }, timeoutMs);

    if (typeof timeoutGuard.unref === 'function') {
      timeoutGuard.unref();
    }

    try {
      await this.#processSettlementUseCase.drain();
      await closeServerPromise;
      await this.#onShutdown?.();
    } finally {
      clearTimeout(timeoutGuard);
      this.#logger.info('Graceful Shutdown completado limpiamente');
    }
  }

  /**
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  async #handleRequest(req, res) {
    const incomingCorrId =
      typeof req.headers['x-correlation-id'] === 'string'
        ? req.headers['x-correlation-id']
        : undefined;

    await runWithCorrelation(
      async () => {
        if (this.#isShuttingDown) {
          sendJson(
            res,
            503,
            {
              error: 'SERVER_SHUTTING_DOWN',
              message: 'El servidor está en proceso de apagado ordenado.',
            },
            { Connection: 'close' },
          );
          return;
        }

        try {
          const method = req.method ?? 'GET';
          const urlObj = new URL(req.url ?? '/', 'http://localhost');
          const pathname = urlObj.pathname;
          if (method === 'GET' && pathname === '/health') {
            sendJson(res, 200, {
              status: 'UP',
              service: 'fx-sentinel-engine',
              storageDriver: this.#storageDriver,
              activeSockets: this.#activeSockets.size,
              resilience: this.#processSettlementUseCase.getResilienceHealth(),
              timestamp: new Date().toISOString(),
            });
            return;
          }

          if (method === 'POST' && pathname === '/webhooks/settlement') {
            await this.#handleSettlementWebhook(req, res);
            return;
          }

          if (method === 'POST' && pathname === '/webhooks/settlement/batch') {
            await this.#handleBatchWebhook(req, res);
            return;
          }

          if (pathname.startsWith('/api/')) {
            const providedToken = extractApiToken(req);
            if (!timingSafeTokenEqual(providedToken, this.#apiAuthToken)) {
              this.#logger.warn('Acceso denegado a endpoint /api/* por credenciales inválidas o ausentes', {
                method,
                pathname,
                remoteAddress: req.socket.remoteAddress,
              });
              sendJson(
                res,
                401,
                {
                  error: 'UNAUTHORIZED',
                  message:
                    'Autenticación requerida. Envíe `Authorization: Bearer <token>` o `X-API-Key: <token>`.',
                },
                { 'WWW-Authenticate': 'Bearer realm="fx-sentinel-api"' },
              );
              return;
            }
          }

          if (method === 'POST' && pathname === '/api/slippage/evaluate') {
            await this.#handleEvaluateSlippage(req, res);
            return;
          }

          if (method === 'GET' && pathname === '/api/transactions') {
            const status = urlObj.searchParams.get('status') ?? undefined;
            const limitParam = urlObj.searchParams.get('limit');
            const parsedLimit = limitParam !== null ? Number(limitParam) : NaN;
            const limit =
              Number.isInteger(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 500) : 100;
            const txs = await this.#transactionRepo.listAll({ status, limit });
            sendJson(res, 200, {
              count: txs.length,
              transactions: txs.map((t) => t.toJSON()),
            });
            return;
          }

          if (method === 'GET' && pathname === '/api/pools') {
            const pools = await this.#liquidityPoolRepo.listAll();
            sendJson(res, 200, {
              count: pools.length,
              pools: pools.map((p) => p.snapshot()),
            });
            return;
          }

          if (method === 'GET' && pathname === '/api/dlq') {
            const entries = await this.#dlq.listPending();
            sendJson(res, 200, {
              count: entries.length,
              entries,
            });
            return;
          }

          sendJson(res, 404, {
            error: 'NOT_FOUND',
            message: `Ruta no encontrada: ${method} ${pathname}`,
          });
        } catch (error) {
          this.#handleError(res, error);
        }
      },
      { correlationId: incomingCorrId, operation: `${req.method ?? 'GET'} ${req.url ?? '/'}` },
    );
  }

  /**
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  async #handleSettlementWebhook(req, res) {
    const rawBody = await readRawBody(req, this.#maxBodyBytes);
    const headerIdemKey =
      typeof req.headers['x-idempotency-key'] === 'string'
        ? req.headers['x-idempotency-key'].trim()
        : undefined;

    const sigCheck = verifyWebhookSignature({
      rawBody,
      signatureHeader:
        typeof req.headers['x-sentinel-signature'] === 'string'
          ? req.headers['x-sentinel-signature']
          : undefined,
      timestampHeader:
        typeof req.headers['x-sentinel-timestamp'] === 'string'
          ? req.headers['x-sentinel-timestamp']
          : undefined,
      idempotencyKeyHeader: headerIdemKey,
      requireIdempotencyKey: true,
      secret: this.#hmacSecret,
    });

    if (!sigCheck.valid) {
      this.#logger.warn('Webhook rechazado por firma HMAC inválida', { reason: sigCheck.reason });
      sendJson(res, 401, {
        error: 'INVALID_WEBHOOK_SIGNATURE',
        message: sigCheck.reason,
      });
      return;
    }

    const body = this.#parseJsonBody(rawBody);

    const result = await this.#processSettlementUseCase.execute({
      idempotencyKey: headerIdemKey ?? '',
      pair: String(body.pair ?? ''),
      amount: /** @type {string | number} */ (body.amount),
      expectedRate: Number(body.expectedRate),
      metadata:
        typeof body.metadata === 'object' && body.metadata !== null
          ? /** @type {Record<string, unknown>} */ (body.metadata)
          : {},
      correlationId: getCorrelationId(),
    });

    let statusCode = 200;
    if (result.transaction.status === TRANSACTION_STATUS.SETTLED && !result.deduplicated) {
      statusCode = 201;
    } else if (result.transaction.status === TRANSACTION_STATUS.FAILED_DLQ) {
      statusCode = 503;
    }

    sendJson(res, statusCode, {
      deduplicated: result.deduplicated,
      correlationId: result.correlationId,
      dlqEntryId: result.dlqEntryId,
      transaction: result.transaction.toJSON(),
    });
  }

  /**
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  async #handleBatchWebhook(req, res) {
    const rawBody = await readRawBody(req, this.#maxBodyBytes);
    const sigCheck = verifyWebhookSignature({
      rawBody,
      signatureHeader:
        typeof req.headers['x-sentinel-signature'] === 'string'
          ? req.headers['x-sentinel-signature']
          : undefined,
      timestampHeader:
        typeof req.headers['x-sentinel-timestamp'] === 'string'
          ? req.headers['x-sentinel-timestamp']
          : undefined,
      requireIdempotencyKey: false,
      secret: this.#hmacSecret,
    });

    if (!sigCheck.valid) {
      this.#logger.warn('Webhook batch rechazado por firma HMAC inválida', {
        reason: sigCheck.reason,
        remoteAddress: req.socket.remoteAddress,
      });
      sendJson(res, 401, {
        error: 'INVALID_WEBHOOK_SIGNATURE',
        message: sigCheck.reason,
      });
      return;
    }

    const MAX_BATCH_ITEMS = 100;
    const body = this.#parseJsonBody(rawBody);
    if (!Array.isArray(body.items) || body.items.length === 0) {
      sendJson(res, 400, {
        error: 'INVALID_BATCH_PAYLOAD',
        message: 'Se requiere un arreglo no vacío en la propiedad `items`.',
      });
      return;
    }
    if (body.items.length > MAX_BATCH_ITEMS) {
      sendJson(res, 400, {
        error: 'BATCH_TOO_LARGE',
        message: `El lote excede el máximo permitido de ${MAX_BATCH_ITEMS} elementos.`,
      });
      return;
    }

    const commands = body.items.map((item) => {
      const obj = /** @type {Record<string, unknown>} */ (item ?? {});
      return {
        idempotencyKey: String(obj.idempotencyKey ?? ''),
        pair: String(obj.pair ?? ''),
        amount: /** @type {string | number} */ (obj.amount),
        expectedRate: Number(obj.expectedRate),
        metadata:
          typeof obj.metadata === 'object' && obj.metadata !== null
            ? /** @type {Record<string, unknown>} */ (obj.metadata)
            : {},
      };
    });

    const settled = await this.#processSettlementUseCase.executeBatch(commands);
    const results = settled.map((entry) =>
      entry.status === 'fulfilled'
        ? {
            ok: true,
            deduplicated: entry.value.deduplicated,
            dlqEntryId: entry.value.dlqEntryId,
            transaction: entry.value.transaction.toJSON(),
          }
        : {
            ok: false,
            error: entry.reason instanceof DomainError
              ? entry.reason.toJSON()
              : { message: entry.reason instanceof Error ? entry.reason.message : String(entry.reason) },
          },
    );

    sendJson(res, 200, {
      total: results.length,
      results,
    });
  }

  /**
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  async #handleEvaluateSlippage(req, res) {
    const rawBody = await readRawBody(req, this.#maxBodyBytes);
    const body = this.#parseJsonBody(rawBody);

    const { evaluation, rateSource } = await this.#evaluateSlippageUseCase.execute({
      pair: String(body.pair ?? ''),
      amount: /** @type {string | number} */ (body.amount),
      expectedRate: Number(body.expectedRate),
      ...(typeof body.executedRate === 'number' ? { executedRate: body.executedRate } : {}),
    });

    sendJson(res, 200, {
      rateSource,
      evaluation: {
        ...evaluation,
        expectedOutput: evaluation.expectedOutput.toJSON(),
        executedOutput: evaluation.executedOutput.toJSON(),
        varianceAmount: evaluation.varianceAmount.toJSON(),
        hedgeBuffer: evaluation.hedgeBuffer.toJSON(),
      },
    });
  }

  /**
   * @param {Buffer} rawBody
   * @returns {Record<string, unknown>}
   */
  #parseJsonBody(rawBody) {
    try {
      const parsed = JSON.parse(rawBody.toString('utf8'));
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error('El cuerpo JSON debe ser un objeto.');
      }
      return /** @type {Record<string, unknown>} */ (parsed);
    } catch (error) {
      throw Object.assign(
        new Error(`JSON inválido en el cuerpo de la petición: ${error instanceof Error ? error.message : String(error)}`),
        { statusCode: 400 },
      );
    }
  }

  /**
   * @param {http.ServerResponse} res
   * @param {unknown} error
   */
  #handleError(res, error) {
    if (res.writableEnded || res.destroyed) {
      return;
    }

    if (
      typeof error === 'object' &&
      error !== null &&
      'clientAborted' in error &&
      error.clientAborted === true
    ) {
      this.#logger.warn('Petición interrumpida por cierre abrupto del cliente', {
        message: error instanceof Error ? error.message : String(error),
      });
      if (!res.headersSent) {
        res.end();
      }
      return;
    }

    if (error instanceof DomainError) {
      sendJson(res, 422, {
        error: error.code,
        message: error.message,
        details: error.details,
      });
      return;
    }

    if (error instanceof QueueOverflowError) {
      sendJson(
        res,
        503,
        {
          error: error.code,
          message: error.message,
        },
        { 'Retry-After': '1' },
      );
      return;
    }

    if (
      typeof error === 'object' &&
      error !== null &&
      'statusCode' in error &&
      typeof error.statusCode === 'number'
    ) {
      const shouldClose =
        ('closeConnection' in error && error.closeConnection === true) || error.statusCode === 413;
      sendJson(
        res,
        error.statusCode,
        {
          error: error.statusCode === 413 ? 'PAYLOAD_TOO_LARGE' : 'HTTP_REQUEST_ERROR',
          message: error instanceof Error ? error.message : 'Solicitud inválida',
        },
        shouldClose ? { Connection: 'close' } : {},
      );
      return;
    }

    this.#logger.error('Error interno no controlado en WebhookServer', { error });
    sendJson(res, 500, {
      error: 'INTERNAL_SERVER_ERROR',
      message: 'Ocurrió un error interno inesperado.',
    });
  }
}
