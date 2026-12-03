import { Body, Controller, Delete, Get, HttpCode, Inject, Post } from '@nestjs/common';
import type pg from 'pg';
import { z } from 'zod';
import type { AccessClaims } from '@project/identity';
import { Auth, Public } from '../auth/decorators.js';
import { parseBody } from '../http.js';
import { APP_CONFIG, type AppConfig } from '../config.js';
import { PG_POOL } from '../infra.module.js';

const Subscription = z.object({
  endpoint: z.string().url().startsWith('https://').max(1000),
  keys: z.object({ p256dh: z.string().min(20).max(200), auth: z.string().min(8).max(100) }),
});

/** Turning notifications on and off for the signed-in person's device. */
@Controller()
export class PushController {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** The public VAPID key browsers need to subscribe; null when push is not configured. */
  @Public()
  @Get('push/key')
  key() {
    return { publicKey: this.config.VAPID_PUBLIC_KEY ?? null };
  }

  @Post('me/push/subscriptions')
  @HttpCode(204)
  async subscribe(@Body() body: unknown, @Auth() auth: AccessClaims) {
    const s = parseBody(Subscription, body);
    // The same device signing in as someone else moves to them.
    await this.pool.query(
      `INSERT INTO push_subscription (person_id, endpoint, p256dh, auth) VALUES ($1, $2, $3, $4)
       ON CONFLICT (endpoint) DO UPDATE SET person_id = $1, p256dh = $3, auth = $4, failures = 0`,
      [auth.sub, s.endpoint, s.keys.p256dh, s.keys.auth],
    );
  }

  @Delete('me/push/subscriptions')
  @HttpCode(204)
  async unsubscribe(@Body() body: unknown, @Auth() auth: AccessClaims) {
    const { endpoint } = parseBody(z.object({ endpoint: z.string().max(1000) }), body);
    await this.pool.query('DELETE FROM push_subscription WHERE endpoint = $1 AND person_id = $2', [endpoint, auth.sub]);
  }
}
