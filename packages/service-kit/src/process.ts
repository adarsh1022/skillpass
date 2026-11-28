import type { Server } from 'node:http';
import type { Logger } from 'pino';

export type ShutdownStep = [name: string, run: () => Promise<unknown>];

/** On SIGINT/SIGTERM run steps in order (stop HTTP first, then broker, then DB), bounded by a timeout. */
export function registerGracefulShutdown(logger: Logger, steps: ShutdownStep[], timeoutMs = 10_000): void {
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutting down');
    setTimeout(() => {
      logger.error('shutdown timed out; forcing exit');
      process.exit(1);
    }, timeoutMs).unref();
    for (const [name, run] of steps) {
      try {
        await run();
      } catch (err) {
        logger.error({ err, step: name }, 'shutdown step failed');
      }
    }
    logger.info('shutdown complete');
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}

/** Crash loudly on programmer errors; the orchestrator restarts the process. */
export function installProcessErrorHandlers(logger: Logger): void {
  process.on('unhandledRejection', (reason) => {
    logger.fatal({ err: reason }, 'unhandled promise rejection');
    process.exit(1);
  });
  process.on('uncaughtException', (err) => {
    logger.fatal({ err }, 'uncaught exception');
    process.exit(1);
  });
}

export function closeHttpServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
    server.closeIdleConnections();
  });
}
