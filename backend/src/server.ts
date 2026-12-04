import { loadConfig } from './config/env.js';
import { buildApp } from './app.js';

async function start(): Promise<void> {
  const cfg = loadConfig();
  const { app } = await buildApp(cfg);

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'Shutting down BursaBrowser...');
    await app.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ host: cfg.HOST, port: cfg.PORT });
  app.log.info(`BursaBrowser API listening on http://${cfg.HOST}:${cfg.PORT}`);
}

start().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
