import { buildApp } from './app.js';
import { config } from './config.js';
import { closePools } from './db/pool.js';
import { startScheduler, stopScheduler } from './jobs/scheduler.js';

const app = await buildApp();
await app.listen({ port: config.port, host: config.host });
console.log(`AIEC platform API listening on http://${config.host}:${config.port}`);
if (config.jobsEnabled) startScheduler({ intervalMs: config.jobsIntervalMs });

async function shutdown(signal: string) {
  console.log(`${signal} received, shutting down`);
  stopScheduler();
  await app.close();
  await closePools();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
