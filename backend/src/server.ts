import { loadConfig } from './config/env.js';
import { buildApp } from './app.js';

async function start(): Promise<void> {
  const cfg = loadConfig();
  const { app, services } = await buildApp(cfg);
  const [branding, deployPorts] = await Promise.all([
    services.settingsService.getPublicBranding(),
    services.settingsService.getDeployPorts(cfg.PORT)
  ]);

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, `Shutting down ${branding.systemName}...`);
    await app.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ host: cfg.HOST, port: deployPorts.appPort });
  app.log.info(
    `${branding.systemName} API listening on http://${cfg.HOST}:${deployPorts.appPort}`
  );
}

start().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
