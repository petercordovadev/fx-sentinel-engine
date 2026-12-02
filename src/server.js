/**
 * @fileoverview Punto de entrada del microservicio HTTP con manejo de señales
 * `SIGINT` y `SIGTERM` para Graceful Shutdown.
 */

import { createApplication } from './bootstrap.js';
import { WebhookServer } from './interfaces/http/WebhookServer.js';

async function main() {
  const app = await createApplication();

  const server = new WebhookServer({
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

  await server.start();

  let shuttingDown = false;
  /**
   * @param {string} signal
   */
  const handleSignal = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;

    app.logger.warn(`Señal ${signal} recibida; iniciando apagado ordenado`);
    try {
      await server.stop({ timeoutMs: 10_000 });
      process.exit(0);
    } catch (error) {
      app.logger.error('Error durante Graceful Shutdown', { error });
      process.exit(1);
    }
  };

  process.once('SIGINT', () => void handleSignal('SIGINT'));
  process.once('SIGTERM', () => void handleSignal('SIGTERM'));
}

main().catch((error) => {
  process.stderr.write(
    `${JSON.stringify({ timestamp: new Date().toISOString(), level: 'error', message: 'Fallo fatal en arranque', error: error instanceof Error ? error.message : String(error) })}\n`,
  );
  process.exit(1);
});
