/**
 * @fileoverview Motor de la CLI Administrativa (`fx-sentinel`).
 *
 * NOTA PEDAGÓGICA DE ARQUITECTURA:
 * En Arquitectura Hexagonal, una CLI es simplemente otro **Adaptador Primario (Driving Adapter)**
 * al mismo nivel que el servidor HTTP. Reutiliza exactamente los mismos Casos de Uso
 * (`ProcessSettlementUseCase`, `EvaluateSlippageUseCase`) y repositorios sin duplicar
 * ninguna regla de negocio.
 */

import { createHash } from 'node:crypto';
import { IdempotencyKey } from '../../domain/index.js';
import { createApplication } from '../../bootstrap.js';
import { signWebhookPayload } from '../http/HmacVerifier.js';

const MAX_IDEMPOTENCY_KEY_LENGTH = 128;

/**
 * Construye una clave de idempotencia válida (<= 128 caracteres) para un intento de replay de DLQ.
 * Garantiza determinismo por intento y evita desbordar el límite máximo de `IdempotencyKey`.
 *
 * @param {string} originalKey
 * @param {number} nextAttempt
 * @returns {string}
 */
export function buildReplayIdempotencyKey(originalKey, nextAttempt) {
  const suffix = `_replay_${nextAttempt}`;
  if (originalKey.length + suffix.length <= MAX_IDEMPOTENCY_KEY_LENGTH) {
    return `${originalKey}${suffix}`;
  }
  const digest = createHash('sha256').update(originalKey).digest('hex').slice(0, 16);
  const tail = `_${digest}${suffix}`;
  const prefixLength = Math.max(8, MAX_IDEMPOTENCY_KEY_LENGTH - tail.length);
  return `${originalKey.slice(0, prefixLength)}${tail}`;
}

/**
 * Parsea argumentos estilo `--clave valor` sin dependencias externas (`yargs`/`commander`).
 * @param {readonly string[]} argv
 * @returns {{ positional: string[], flags: Record<string, string> }}
 */
export function parseCliArgs(argv) {
  /** @type {string[]} */
  const positional = [];
  /** @type {Record<string, string>} */
  const flags = {};

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = 'true';
      }
    } else {
      positional.push(token);
    }
  }

  return { positional, flags };
}

/**
 * Ejecuta un comando administrativo de `fx-sentinel` y devuelve el código de salida.
 *
 * @param {readonly string[]} argv
 * @param {{
 *   stdout?: (text: string) => void,
 *   stderr?: (text: string) => void,
 *   appOverrides?: import('../../bootstrap.js').AppConfigOverrides,
 * }} [io={}]
 * @returns {Promise<number>}
 */
export async function runCli(argv, io = {}) {
  const stdout = io.stdout ?? ((text) => process.stdout.write(`${text}\n`));
  const stderr = io.stderr ?? ((text) => process.stderr.write(`${text}\n`));

  const { positional, flags } = parseCliArgs(argv);
  const command = positional[0] ?? 'help';

  if (command === 'help' || command === '--help' || command === '-h') {
    stdout(
      [
        'fx-sentinel-engine CLI — Auditoría, Simulación FX y Reprocesamiento DLQ',
        '',
        'Comandos disponibles:',
        '  audit                                                        Muestra estado del ledger, pools y DLQ',
        '  simulate --pair USD/EUR --amount 1000 --expected 0.92 [--executed 0.916]',
        '                                                               Evalúa slippage y cálculo de hedge',
        '  settle --pair USD/EUR --amount 1000 --expected 0.92 [--key idem_xxx]',
        '                                                               Ejecuta una liquidación manual',
        '  dlq list                                                     Lista fallos pendientes en la DLQ',
        '  dlq replay [--id <dlqId>]                                    Reprocesa fallos pendientes de la DLQ',
        '  sign --payload \'{"pair":"USD/EUR",...}\' [--key <idemKey>] [--timestamp <unix>] [--secret ...]',
        '                                                               Genera firma HMAC-SHA256 Standard Webhooks',
      ].join('\n'),
    );
    return 0;
  }

  if (command === 'sign') {
    const payload = flags.payload;
    if (!payload) {
      stderr('Error: --payload es obligatorio para `sign`.');
      return 1;
    }
    const secret = flags.secret ?? process.env.WEBHOOK_HMAC_SECRET ?? 'dev-sentinel-hmac-secret-change-me';
    const timestamp = flags.timestamp ?? String(Math.floor(Date.now() / 1000));
    const idempotencyKey = flags.key ?? flags['idempotency-key'];
    const signature = signWebhookPayload(payload, secret, {
      timestamp,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });
    stdout(
      JSON.stringify(
        {
          signatureHeader: 'X-Sentinel-Signature',
          signature,
          timestampHeader: 'X-Sentinel-Timestamp',
          timestamp,
          ...(idempotencyKey
            ? { idempotencyKeyHeader: 'X-Idempotency-Key', idempotencyKey }
            : {}),
        },
        null,
        2,
      ),
    );
    return 0;
  }

  const app = await createApplication({
    logLevel: 'error',
    ...(flags.db ? { dbPath: flags.db } : {}),
    ...(flags.driver === 'json' || flags.driver === 'sqlite' ? { storageDriver: flags.driver } : {}),
    ...io.appOverrides,
  });

  try {
    if (command === 'audit') {
      const [transactions, pools, pendingDlq] = await Promise.all([
        app.transactionRepo.listAll(),
        app.liquidityPoolRepo.listAll(),
        app.dlq.listPending(),
      ]);

      /** @type {Record<string, number>} */
      const byStatus = {};
      for (const tx of transactions) {
        byStatus[tx.status] = (byStatus[tx.status] ?? 0) + 1;
      }

      stdout(
        JSON.stringify(
          {
            storageDriver: app.storageDriver,
            ledger: {
              totalTransactions: transactions.length,
              byStatus,
            },
            liquidityPools: pools.map((p) => p.snapshot()),
            deadLetterQueue: {
              pendingCount: pendingDlq.length,
            },
          },
          null,
          2,
        ),
      );
      return 0;
    }

    if (command === 'simulate') {
      const pair = flags.pair;
      const amount = flags.amount;
      const expected = Number(flags.expected);
      if (!pair || !amount || !Number.isFinite(expected)) {
        stderr('Uso: fx-sentinel simulate --pair USD/EUR --amount 1000 --expected 0.92 [--executed 0.916]');
        return 1;
      }

      const { evaluation, rateSource } = await app.evaluateSlippageUseCase.execute({
        pair,
        amount,
        expectedRate: expected,
        ...(flags.executed !== undefined ? { executedRate: Number(flags.executed) } : {}),
      });

      stdout(
        JSON.stringify(
          {
            rateSource,
            verdict: evaluation.verdict,
            slippageBps: evaluation.slippageBps,
            expectedOutput: evaluation.expectedOutput.toString(),
            executedOutput: evaluation.executedOutput.toString(),
            variance: evaluation.varianceAmount.toString(),
            hedgeBuffer: evaluation.hedgeBuffer.toString(),
          },
          null,
          2,
        ),
      );
      return 0;
    }

    if (command === 'settle') {
      const pair = flags.pair;
      const amount = flags.amount;
      const expected = Number(flags.expected);
      if (!pair || !amount || !Number.isFinite(expected)) {
        stderr('Uso: fx-sentinel settle --pair USD/EUR --amount 1000 --expected 0.92 [--key idem_xxx]');
        return 1;
      }

      const result = await app.processSettlementUseCase.execute({
        idempotencyKey: flags.key ?? IdempotencyKey.generate('cli').value,
        pair,
        amount,
        expectedRate: expected,
        metadata: { source: 'cli' },
      });

      stdout(
        JSON.stringify(
          {
            deduplicated: result.deduplicated,
            correlationId: result.correlationId,
            dlqEntryId: result.dlqEntryId,
            transaction: result.transaction.toJSON(),
          },
          null,
          2,
        ),
      );
      return result.transaction.status === 'FAILED_DLQ' ? 2 : 0;
    }

    if (command === 'dlq') {
      const subcommand = positional[1] ?? 'list';
      if (subcommand === 'list') {
        const pending = await app.dlq.listPending();
        stdout(JSON.stringify({ pendingCount: pending.length, entries: pending }, null, 2));
        return 0;
      }

      if (subcommand === 'replay') {
        const entries = flags.id
          ? [await app.dlq.findById(flags.id)].filter(
              (/** @type {import('../../application/ports/index.js').DeadLetterEntry | null} */ e) =>
                e !== null && e.status === 'PENDING',
            )
          : await app.dlq.listPending();

        const replayed = [];
        for (const entry of entries) {
          if (!entry) continue;
          const payload = entry.payload;
          const nextAttempt = entry.attempts + 1;
          const replayKey = buildReplayIdempotencyKey(entry.idempotencyKey, nextAttempt);
          const replayResult = await app.processSettlementUseCase.execute({
            idempotencyKey: replayKey,
            pair: String(payload.pair ?? ''),
            amount: /** @type {string | number} */ (payload.amount),
            expectedRate: Number(payload.expectedRate),
            replayOfDlqId: entry.id,
            metadata: {
              ...(typeof payload.metadata === 'object' && payload.metadata !== null
                ? /** @type {Record<string, unknown>} */ (payload.metadata)
                : {}),
              replayedFromDlqId: entry.id,
              replayAttempt: nextAttempt,
            },
          });

          if (replayResult.transaction.status !== 'FAILED_DLQ') {
            await app.dlq.markReprocessed(entry.id);
          }

          const refreshedEntry = await app.dlq.findById(entry.id);

          replayed.push({
            dlqId: entry.id,
            replayIdempotencyKey: replayKey,
            attempts: refreshedEntry?.attempts ?? nextAttempt,
            newTransactionId: replayResult.transaction.id,
            status: replayResult.transaction.status,
          });
        }

        stdout(JSON.stringify({ replayedCount: replayed.length, replayed }, null, 2));
        return 0;
      }
    }

    stderr(`Comando desconocido: '${command}'. Ejecute 'fx-sentinel help'.`);
    return 1;
  } finally {
    await app.shutdown();
  }
}
