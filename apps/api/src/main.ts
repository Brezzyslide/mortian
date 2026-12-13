import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { runMigrations } from '@project/db';
import { AppModule } from './app.module.js';
import { loadConfig } from './config.js';
import { createPool } from './db.js';

export async function createApp(config = loadConfig(), overrides: Parameters<typeof AppModule.forRoot>[1] = {}) {
  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(config, overrides), {
    logger: config.APP_ENV === 'test' ? false : ['error', 'warn', 'log'],
    rawBody: true, // webhook signatures are verified over the exact bytes received
  });
  app.setGlobalPrefix('v1');
  app.set('trust proxy', 1); // behind the AWS load balancer: req.ip is the client, not the ALB
  app.disable('x-powered-by');
  // The phone apps load the customer app from inside the app, so their requests are cross-origin.
  app.enableCors({
    origin: config.NATIVE_APP_ORIGINS,
    credentials: false,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    // Document details (number, expiry, camera capture) travel in headers so they stay out of access logs.
    allowedHeaders: ['authorization', 'content-type', 'x-document-number', 'x-document-expires', 'x-capture-at', 'x-capture-lat', 'x-capture-lng', 'x-document-name'],
    maxAge: 600,
  });
  app.useBodyParser('json', { limit: '100kb' });
  // Customer document uploads only (the type is checked again from the bytes).
  app.useBodyParser('raw', { type: ['image/jpeg', 'image/png', 'application/pdf'], limit: '8mb' });
  return app;
}

async function main(): Promise<void> {
  const config = loadConfig();
  if (config.MIGRATE_ON_BOOT) {
    const pool = createPool(config, 1);
    await runMigrations(pool);
    await pool.end();
  }
  const app = await createApp(config);
  app.enableShutdownHooks();
  await app.listen(config.PORT);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  void main();
}
