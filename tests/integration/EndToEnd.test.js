import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createApplication } from '../../src/bootstrap.js';
import { WebhookServer } from '../../src/interfaces/http/WebhookServer.js';
import {
  signWebhookPayload,
  verifyWebhookSignature,
} from '../../src/interfaces/http/HmacVerifier.js';
import { buildReplayIdempotencyKey, runCli } from '../../src/interfaces/cli/CliRunner.js';
import {
  createLedgerStore,
  JsonLedgerStore,
  SqliteLedgerStore,
} from '../../src/infrastructure/persistence/index.js';
import { LiquidityPool, Money, TRANSACTION_STATUS } from '../../src/domain/index.js';

describe('Integration: HTTP WebhookServer + HMAC + SQLite WAL + Graceful Shutdown', () => {
  const SECRET = 'test-hmac-secret-enterprise-2026';
  const API_TOKEN = 'test-api-bearer-token-enterprise-2026';

  /** @type {string} */
  let tempDir;
  /** @type {WebhookServer} */
  let server;
  /** @type {string} */
  let baseUrl;

  before(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'fx-sentinel-e2e-'));
    const app = await createApplication({
      host: '127.0.0.1',
      port: 0,
      hmacSecret: SECRET,
      apiAuthToken: API_TOKEN,
      storageDriver: 'sqlite',
      dbPath: join(tempDir, 'ledger.db'),
      referenceRates: { 'USD/EUR': 0.92 },
      logLevel: 'error',
    });

    server = new WebhookServer({
      host: app.config.host,
      port: app.config.port,
      hmacSecret: app.config.hmacSecret,
      apiAuthToken: app.config.apiAuthToken,
      storageDriver: app.storageDriver,
      processSettlementUseCase: app.processSettlementUseCase,
      evaluateSlippageUseCase: app.evaluateSlippageUseCase,
      transactionRepo: app.transactionRepo,
      liquidityPoolRepo: app.liquidityPoolRepo,
      dlq: app.dlq,
      logger: app.logger,
      onShutdown: app.shutdown,
    });

    const started = await server.start();
    baseUrl = started.url;
  });

  after(async () => {
    await server.stop({ timeoutMs: 3_000 });
    await rm(tempDir, { recursive: true, force: true });
  });

  it('expone GET /health público con estado UP, driver sqlite y métricas de resiliencia', async () => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    assert.ok(res.headers.get('x-correlation-id'));

    const body = /** @type {Record<string, unknown>} */ (await res.json());
    assert.equal(body.status, 'UP');
    assert.equal(body.storageDriver, 'sqlite');
    assert.ok(body.resilience);
  });

  it('protege todos los endpoints /api/* con Bearer o X-API-Key (401 sin/con credenciales inválidas, 200 con válidas)', async () => {
    const endpoints = [
      { method: 'GET', path: '/api/transactions' },
      { method: 'GET', path: '/api/pools' },
      { method: 'GET', path: '/api/dlq' },
      {
        method: 'POST',
        path: '/api/slippage/evaluate',
        body: JSON.stringify({ pair: 'USD/EUR', amount: '100.00', expectedRate: 0.92 }),
      },
    ];

    for (const ep of endpoints) {
      // Sin credenciales -> 401
      const noAuth = await fetch(`${baseUrl}${ep.path}`, {
        method: ep.method,
        headers: ep.body ? { 'Content-Type': 'application/json' } : {},
        body: ep.body,
      });
      assert.equal(noAuth.status, 401, `${ep.method} ${ep.path} debe devolver 401 sin credenciales`);

      // Con Bearer inválido -> 401
      const badBearer = await fetch(`${baseUrl}${ep.path}`, {
        method: ep.method,
        headers: {
          ...(ep.body ? { 'Content-Type': 'application/json' } : {}),
          Authorization: 'Bearer wrong-token-value',
        },
        body: ep.body,
      });
      assert.equal(badBearer.status, 401, `${ep.method} ${ep.path} debe devolver 401 con Bearer inválido`);

      // Con X-API-Key inválido -> 401
      const badKey = await fetch(`${baseUrl}${ep.path}`, {
        method: ep.method,
        headers: {
          ...(ep.body ? { 'Content-Type': 'application/json' } : {}),
          'X-API-Key': 'wrong-api-key',
        },
        body: ep.body,
      });
      assert.equal(badKey.status, 401, `${ep.method} ${ep.path} debe devolver 401 con X-API-Key inválido`);

      // Con Bearer válido -> 200
      const okBearer = await fetch(`${baseUrl}${ep.path}`, {
        method: ep.method,
        headers: {
          ...(ep.body ? { 'Content-Type': 'application/json' } : {}),
          Authorization: `Bearer ${API_TOKEN}`,
        },
        body: ep.body,
      });
      assert.equal(okBearer.status, 200, `${ep.method} ${ep.path} debe devolver 200 con Bearer válido`);

      // Con X-API-Key válido -> 200
      const okKey = await fetch(`${baseUrl}${ep.path}`, {
        method: ep.method,
        headers: {
          ...(ep.body ? { 'Content-Type': 'application/json' } : {}),
          'X-API-Key': API_TOKEN,
        },
        body: ep.body,
      });
      assert.equal(okKey.status, 200, `${ep.method} ${ep.path} debe devolver 200 con X-API-Key válido`);
    }
  });

  it('rechaza con 401 webhooks sin firma, sin timestamp, timestamp expirado o con X-Idempotency-Key alterada', async () => {
    const payload = JSON.stringify({
      pair: 'USD/EUR',
      amount: '100.00',
      expectedRate: 0.92,
    });
    const nowTs = String(Math.floor(Date.now() / 1000));

    // Sin firma
    const resNoSig = await fetch(`${baseUrl}/webhooks/settlement`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Idempotency-Key': 'wh_unsigned_001',
        'X-Sentinel-Timestamp': nowTs,
      },
      body: payload,
    });
    assert.equal(resNoSig.status, 401);

    // Firma inválida
    const resBadSig = await fetch(`${baseUrl}/webhooks/settlement`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Idempotency-Key': 'wh_badsig_001',
        'X-Sentinel-Timestamp': nowTs,
        'X-Sentinel-Signature': `sha256=${'0'.repeat(64)}`,
      },
      body: payload,
    });
    assert.equal(resBadSig.status, 401);

    // Falta X-Sentinel-Timestamp (ahora obligatorio)
    const sigValidTs = signWebhookPayload(payload, SECRET, {
      timestamp: nowTs,
      idempotencyKey: 'wh_missing_ts_001',
    });
    const resMissingTs = await fetch(`${baseUrl}/webhooks/settlement`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Idempotency-Key': 'wh_missing_ts_001',
        'X-Sentinel-Signature': sigValidTs,
      },
      body: payload,
    });
    assert.equal(resMissingTs.status, 401);

    // Timestamp expirado (> 300s)
    const oldTs = String(Math.floor(Date.now() / 1000) - 600);
    const expiredSig = signWebhookPayload(payload, SECRET, {
      timestamp: oldTs,
      idempotencyKey: 'wh_expired_001',
    });
    const resExpired = await fetch(`${baseUrl}/webhooks/settlement`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Idempotency-Key': 'wh_expired_001',
        'X-Sentinel-Timestamp': oldTs,
        'X-Sentinel-Signature': expiredSig,
      },
      body: payload,
    });
    assert.equal(resExpired.status, 401);

    // Ataque multi-spend: cuerpo y timestamp válidos pero X-Idempotency-Key alterada
    const sigForOriginalKey = signWebhookPayload(payload, SECRET, {
      timestamp: nowTs,
      idempotencyKey: 'wh_original_key_001',
    });
    const resTamperedKey = await fetch(`${baseUrl}/webhooks/settlement`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Idempotency-Key': 'wh_tampered_key_999',
        'X-Sentinel-Timestamp': nowTs,
        'X-Sentinel-Signature': sigForOriginalKey,
      },
      body: payload,
    });
    assert.equal(resTamperedKey.status, 401);

    // Batch sin X-Sentinel-Timestamp -> 401
    const batchBody = JSON.stringify({
      items: [{ idempotencyKey: 'wh_batch_nots_01', pair: 'USD/EUR', amount: '10.00', expectedRate: 0.92 }],
    });
    const resBatchNoTs = await fetch(`${baseUrl}/webhooks/settlement/batch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Sentinel-Signature': signWebhookPayload(batchBody, SECRET, { timestamp: nowTs }),
      },
      body: batchBody,
    });
    assert.equal(resBatchNoTs.status, 401);
  });

  it('procesa un webhook firmado, persiste en SQLite, propaga X-Correlation-Id y deduplica reintentos', async () => {
    const payload = JSON.stringify({
      pair: 'USD/EUR',
      amount: '1000.00',
      expectedRate: 0.92,
      metadata: { client: 'acme-treasury' },
    });
    const idemKey = 'wh_e2e_settle_001';
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = signWebhookPayload(payload, SECRET, { timestamp: ts, idempotencyKey: idemKey });

    const firstRes = await fetch(`${baseUrl}/webhooks/settlement`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Idempotency-Key': idemKey,
        'X-Correlation-Id': 'corr-e2e-999',
        'X-Sentinel-Timestamp': ts,
        'X-Sentinel-Signature': sig,
      },
      body: payload,
    });

    assert.equal(firstRes.status, 201);
    assert.equal(firstRes.headers.get('x-correlation-id'), 'corr-e2e-999');

    const firstBody = /** @type {{ deduplicated: boolean, transaction: { id: string, status: string, settledAmount: { amount: string } } }} */ (
      await firstRes.json()
    );
    assert.equal(firstBody.deduplicated, false);
    assert.equal(firstBody.transaction.status, TRANSACTION_STATUS.SETTLED);
    assert.equal(firstBody.transaction.settledAmount.amount, '920.00');

    // Reenvío duplicado con la misma X-Idempotency-Key -> 200 OK y deduplicated: true
    const dupRes = await fetch(`${baseUrl}/webhooks/settlement`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Idempotency-Key': idemKey,
        'X-Sentinel-Timestamp': ts,
        'X-Sentinel-Signature': sig,
      },
      body: payload,
    });

    assert.equal(dupRes.status, 200);
    const dupBody = /** @type {{ deduplicated: boolean, transaction: { id: string } }} */ (
      await dupRes.json()
    );
    assert.equal(dupBody.deduplicated, true);
    assert.equal(dupBody.transaction.id, firstBody.transaction.id);

    // Confirmamos en GET /api/pools autenticado que solo se descontaron 920.00 EUR (500,000 - 920 = 499,080.00)
    const poolsRes = await fetch(`${baseUrl}/api/pools`, {
      headers: { Authorization: `Bearer ${API_TOKEN}` },
    });
    assert.equal(poolsRes.status, 200);
    const poolsBody = /** @type {{ pools: Array<{ currency: string, available: { amount: string } }> }} */ (
      await poolsRes.json()
    );
    const eurPool = poolsBody.pools.find((p) => p.currency === 'EUR');
    assert.equal(eurPool?.available.amount, '499080.00');
  });

  it('rechaza por slippage excesivo vía webhook y procesa lotes con WorkerPool', async () => {
    const ts = String(Math.floor(Date.now() / 1000));
    const rejectKey = 'wh_e2e_slippage_reject';
    // Slippage adverso extremo: expected 0.95 vs live 0.92 (~315 bps > 50 bps)
    const badSlippagePayload = JSON.stringify({
      pair: 'USD/EUR',
      amount: '500.00',
      expectedRate: 0.95,
    });
    const resReject = await fetch(`${baseUrl}/webhooks/settlement`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Idempotency-Key': rejectKey,
        'X-Sentinel-Timestamp': ts,
        'X-Sentinel-Signature': signWebhookPayload(badSlippagePayload, SECRET, {
          timestamp: ts,
          idempotencyKey: rejectKey,
        }),
      },
      body: badSlippagePayload,
    });
    assert.equal(resReject.status, 200);
    const rejectBody = /** @type {{ transaction: { status: string } }} */ (await resReject.json());
    assert.equal(rejectBody.transaction.status, TRANSACTION_STATUS.REJECTED);

    // Lote concurrente en /webhooks/settlement/batch
    const batchPayload = JSON.stringify({
      items: [
        { idempotencyKey: 'wh_batch_e2e_01', pair: 'USD/EUR', amount: '100.00', expectedRate: 0.92 },
        { idempotencyKey: 'wh_batch_e2e_02', pair: 'USD/EUR', amount: '200.00', expectedRate: 0.92 },
      ],
    });
    const resBatch = await fetch(`${baseUrl}/webhooks/settlement/batch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Sentinel-Timestamp': ts,
        'X-Sentinel-Signature': signWebhookPayload(batchPayload, SECRET, { timestamp: ts }),
      },
      body: batchPayload,
    });
    assert.equal(resBatch.status, 200);
    const batchBody = /** @type {{ total: number, results: Array<{ ok: boolean }> }} */ (
      await resBatch.json()
    );
    assert.equal(batchBody.total, 2);
    assert.equal(batchBody.results.every((r) => r.ok), true);

    // Verificación de endpoint de evaluación de slippage y listado de transacciones (autenticados)
    const evalRes = await fetch(`${baseUrl}/api/slippage/evaluate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': API_TOKEN,
      },
      body: JSON.stringify({ pair: 'USD/EUR', amount: '1000.00', expectedRate: 0.92 }),
    });
    assert.equal(evalRes.status, 200);

    const txListRes = await fetch(`${baseUrl}/api/transactions`, {
      headers: { Authorization: `Bearer ${API_TOKEN}` },
    });
    assert.equal(txListRes.status, 200);
    const txList = /** @type {{ count: number }} */ (await txListRes.json());
    assert.equal(txList.count >= 4, true);
  });

  it('permite flush completo de 413 Payload Too Large y maneja cierres abruptos del cliente', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fx-sentinel-413-'));
    const app = await createApplication({
      host: '127.0.0.1',
      port: 0,
      hmacSecret: SECRET,
      apiAuthToken: API_TOKEN,
      storageDriver: 'sqlite',
      dbPath: join(dir, 'small.db'),
      logLevel: 'error',
    });
    const smallServer = new WebhookServer({
      host: app.config.host,
      port: app.config.port,
      hmacSecret: app.config.hmacSecret,
      apiAuthToken: app.config.apiAuthToken,
      maxBodyBytes: 64,
      storageDriver: app.storageDriver,
      processSettlementUseCase: app.processSettlementUseCase,
      evaluateSlippageUseCase: app.evaluateSlippageUseCase,
      transactionRepo: app.transactionRepo,
      liquidityPoolRepo: app.liquidityPoolRepo,
      dlq: app.dlq,
      logger: app.logger,
      onShutdown: app.shutdown,
    });

    try {
      const started = await smallServer.start();

      // 1) Payload mayor que maxBodyBytes -> respuesta HTTP 413 limpia (sin ECONNRESET)
      const bigBody = JSON.stringify({ data: 'x'.repeat(256) });
      const res413 = await fetch(`${started.url}/api/slippage/evaluate`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${API_TOKEN}`,
        },
        body: bigBody,
      });
      assert.equal(res413.status, 413);
      const body413 = /** @type {{ error: string }} */ (await res413.json());
      assert.equal(body413.error, 'PAYLOAD_TOO_LARGE');

      // 2) Cierre abrupto del cliente a mitad del cuerpo -> servidor sigue sano sin colgarse
      await new Promise((resolve) => {
        const socket = net.connect(started.port, '127.0.0.1', () => {
          socket.write(
            [
              'POST /api/slippage/evaluate HTTP/1.1',
              `Host: 127.0.0.1:${started.port}`,
              `Authorization: Bearer ${API_TOKEN}`,
              'Content-Type: application/json',
              'Content-Length: 50',
              '',
              '{"partial":',
            ].join('\r\n'),
          );
          setTimeout(() => {
            socket.destroy();
            resolve(undefined);
          }, 20);
        });
      });

      const healthAfterAbort = await fetch(`${started.url}/health`);
      assert.equal(healthAfterAbort.status, 200);
    } finally {
      await smallServer.stop({ timeoutMs: 2_000 });
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('Integration: Atomic Disk Fallback (JsonLedgerStore), Dynamic SQLite Import & CLI Runner', () => {
  it('usa puerto por defecto 3100 y exige API_AUTH_TOKEN en NODE_ENV=production', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fx-sentinel-cfg-'));
    const prevEnv = {
      NODE_ENV: process.env.NODE_ENV,
      PORT: process.env.PORT,
      WEBHOOK_HMAC_SECRET: process.env.WEBHOOK_HMAC_SECRET,
      API_AUTH_TOKEN: process.env.API_AUTH_TOKEN,
    };

    try {
      delete process.env.PORT;
      delete process.env.NODE_ENV;
      delete process.env.API_AUTH_TOKEN;

      const devApp = await createApplication({
        dbPath: join(dir, 'dev.db'),
        logLevel: 'error',
      });
      assert.equal(devApp.config.port, 3100);
      await devApp.shutdown();

      process.env.NODE_ENV = 'production';
      process.env.WEBHOOK_HMAC_SECRET = 'prod-hmac-secret-strong';
      delete process.env.API_AUTH_TOKEN;

      await assert.rejects(
        () => createApplication({ dbPath: join(dir, 'prod.db'), logLevel: 'error' }),
        /API_AUTH_TOKEN must be explicitly configured/,
      );
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('degrada automáticamente a JsonLedgerStore cuando node:sqlite no está disponible', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fx-sentinel-fallback-'));
    const jsonPath = join(dir, 'fallback-ledger.json');

    try {
      const { driver, store } = await createLedgerStore({
        driver: 'sqlite',
        dbPath: join(dir, 'unused.db'),
        jsonFallbackPath: jsonPath,
        sqliteLoader: async () => {
          throw new Error('ERR_UNKNOWN_BUILTIN_MODULE: No such built-in module: node:sqlite');
        },
      });
      assert.equal(driver, 'json');
      assert.ok(store instanceof JsonLedgerStore);
      await store.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('persiste y rehidrata atómicamente en disco con JsonLedgerStore entre reinicios', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fx-sentinel-json-'));
    const jsonPath = join(dir, 'atomic-ledger.json');

    try {
      const storeA = new JsonLedgerStore(jsonPath);
      await storeA.liquidityPoolRepository.save(
        new LiquidityPool({
          id: 'pool-eur-disk',
          available: Money.fromDecimal('12345.67', 'EUR'),
        }),
      );
      await storeA.close();

      // Nueva instancia fría leyendo desde disco
      const storeB = new JsonLedgerStore(jsonPath);
      const loadedPool = await storeB.liquidityPoolRepository.findByCurrency('EUR');
      assert.equal(loadedPool?.available.toString(), '12345.67 EUR');
      await storeB.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('ejecuta comandos CLI `simulate`, `settle`, `audit`, `sign` (Standard Webhooks) y `dlq replay` sin duplicar ni romper límite de 128 chars', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fx-sentinel-cli-'));
    const dbPath = join(dir, 'cli.db');

    try {
      /** @type {string[]} */
      const out = [];
      const captureOut = (/** @type {string} */ s) => out.push(s);

      const codeSim = await runCli(
        ['simulate', '--pair', 'USD/EUR', '--amount', '1000', '--expected', '1.0', '--executed', '0.9965'],
        { stdout: captureOut, appOverrides: { dbPath } },
      );
      assert.equal(codeSim, 0);
      assert.equal(JSON.parse(out.at(-1) ?? '{}').verdict, 'APPROVED_WITH_HEDGE');

      const codeSettle = await runCli(
        ['settle', '--pair', 'USD/EUR', '--amount', '250.00', '--expected', '0.92', '--key', 'cli_test_0001'],
        { stdout: captureOut, appOverrides: { dbPath, referenceRates: { 'USD/EUR': 0.92 } } },
      );
      assert.equal(codeSettle, 0);
      assert.equal(JSON.parse(out.at(-1) ?? '{}').transaction.status, TRANSACTION_STATUS.SETTLED);

      const codeAudit = await runCli(['audit'], { stdout: captureOut, appOverrides: { dbPath } });
      assert.equal(codeAudit, 0);
      assert.equal(JSON.parse(out.at(-1) ?? '{}').ledger.totalTransactions, 1);

      // `sign` con formato Standard Webhooks (--key + --timestamp)
      const signPayload = '{"pair":"USD/EUR"}';
      const fixedTs = String(Math.floor(Date.now() / 1000));
      const codeSign = await runCli(
        [
          'sign',
          '--payload',
          signPayload,
          '--key',
          'wh_cli_sign_001',
          '--timestamp',
          fixedTs,
          '--secret',
          'my-secret',
        ],
        { stdout: captureOut },
      );
      assert.equal(codeSign, 0);
      const signedObj = JSON.parse(out.at(-1) ?? '{}');
      assert.match(signedObj.signature, /^sha256=[0-9a-f]{64}$/);
      assert.equal(signedObj.timestamp, fixedTs);
      assert.equal(signedObj.idempotencyKey, 'wh_cli_sign_001');
      assert.equal(
        verifyWebhookSignature({
          rawBody: Buffer.from(signPayload, 'utf8'),
          signatureHeader: signedObj.signature,
          timestampHeader: signedObj.timestamp,
          idempotencyKeyHeader: signedObj.idempotencyKey,
          requireIdempotencyKey: true,
          secret: 'my-secret',
        }).valid,
        true,
      );

      // `dlq replay` con clave original de exactamente 128 caracteres
      const maxLenKey = `dlq_${'k'.repeat(124)}`;
      assert.equal(maxLenKey.length, 128);
      assert.equal(buildReplayIdempotencyKey(maxLenKey, 2).length <= 128, true);

      const sqliteStore = await SqliteLedgerStore.open(dbPath);
      await sqliteStore.deadLetterQueue.enqueue({
        id: 'dlq_test_replay_128',
        transactionId: 'tx-orig-fail',
        idempotencyKey: maxLenKey,
        correlationId: 'corr-dlq-cli-1',
        payload: {
          idempotencyKey: maxLenKey,
          pair: 'USD/EUR',
          amount: '100.00',
          expectedRate: 0.92,
        },
        errorName: 'TransientInfrastructureError',
        errorCode: 'INFRA_TRANSIENT_FAILURE',
        errorMessage: 'upstream down',
        stack: null,
        failedAt: new Date().toISOString(),
        status: 'PENDING',
        attempts: 1,
      });
      await sqliteStore.close();

      // 1er replay con FX roto (puerto muerto local) -> sigue PENDING, attempts pasa a 2 y NO duplica DLQ
      const codeReplayFail = await runCli(['dlq', 'replay', '--id', 'dlq_test_replay_128'], {
        stdout: captureOut,
        appOverrides: {
          dbPath,
          fxApiUrl: 'http://127.0.0.1:1/unreachable-fx',
        },
      });
      assert.equal(codeReplayFail, 0);
      const replayFailJson = JSON.parse(out.at(-1) ?? '{}');
      assert.equal(replayFailJson.replayedCount, 1);
      assert.equal(replayFailJson.replayed[0].status, TRANSACTION_STATUS.FAILED_DLQ);
      assert.equal(replayFailJson.replayed[0].attempts, 2);
      assert.equal(replayFailJson.replayed[0].replayIdempotencyKey.length <= 128, true);

      const storeCheck1 = await SqliteLedgerStore.open(dbPath);
      const pendingAfterFail = await storeCheck1.deadLetterQueue.listPending();
      assert.equal(pendingAfterFail.length, 1, 'No debe duplicar entradas en DLQ al fallar un replay');
      assert.equal(pendingAfterFail[0].id, 'dlq_test_replay_128');
      assert.equal(pendingAfterFail[0].attempts, 2);
      await storeCheck1.close();

      // 2do replay con FX recuperado -> SETTLED, status REPROCESSED, attempts pasa a 3 y 0 pendientes
      const codeReplayOk = await runCli(['dlq', 'replay', '--id', 'dlq_test_replay_128'], {
        stdout: captureOut,
        appOverrides: {
          dbPath,
          referenceRates: { 'USD/EUR': 0.92 },
        },
      });
      assert.equal(codeReplayOk, 0);
      const replayOkJson = JSON.parse(out.at(-1) ?? '{}');
      assert.equal(replayOkJson.replayed[0].status, TRANSACTION_STATUS.SETTLED);
      assert.equal(replayOkJson.replayed[0].attempts, 3);

      const storeCheck2 = await SqliteLedgerStore.open(dbPath);
      assert.equal((await storeCheck2.deadLetterQueue.listPending()).length, 0);
      const finalEntry = await storeCheck2.deadLetterQueue.findById('dlq_test_replay_128');
      assert.equal(finalEntry?.status, 'REPROCESSED');
      assert.equal(finalEntry?.attempts, 3);
      await storeCheck2.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
