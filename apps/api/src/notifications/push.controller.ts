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

  /** The person's inbox: their in-app messages, newest first, and how many are unread. */
  @Get('me/notifications')
  async inbox(@Auth() auth: AccessClaims) {
    const [items, unread] = await Promise.all([
      this.pool.query(
        `SELECT id, template_id AS "templateId", title, body, url, created_at AS "createdAt", read_at AS "readAt"
           FROM notification WHERE person_id = $1 ORDER BY created_at DESC LIMIT 50`,
        [auth.sub],
      ),
      this.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM notification WHERE person_id = $1 AND read_at IS NULL', [auth.sub]),
    ]);
    return { items: items.rows, unread: unread.rows[0]!.n };
  }

  /** Marks messages read: the ones given, or all of them. Only ever the person's own. */
  @Post('me/notifications/read')
  @HttpCode(204)
  async markRead(@Body() body: unknown, @Auth() auth: AccessClaims) {
    const { ids } = parseBody(z.object({ ids: z.array(z.uuid()).max(50).optional() }), body ?? {});
    if (ids?.length) {
      await this.pool.query('UPDATE notification SET read_at = now() WHERE person_id = $1 AND id = ANY($2::uuid[]) AND read_at IS NULL', [auth.sub, ids]);
    } else {
      await this.pool.query('UPDATE notification SET read_at = now() WHERE person_id = $1 AND read_at IS NULL', [auth.sub]);
    }
  }

  /** A phone-app device (Android or iOS) for push through Firebase. A token signed in by someone else moves to this person. */
  @Post('me/push/devices')
  @HttpCode(204)
  async addDevice(@Body() body: unknown, @Auth() auth: AccessClaims) {
    const d = parseBody(z.object({ platform: z.enum(['android', 'ios']), token: z.string().min(20).max(4096) }), body);
    await this.pool.query(
      `INSERT INTO push_device (person_id, platform, token) VALUES ($1, $2, $3)
       ON CONFLICT (token) DO UPDATE SET person_id = EXCLUDED.person_id, platform = EXCLUDED.platform, last_seen_at = now(), failures = 0`,
      [auth.sub, d.platform, d.token],
    );
  }

  /** Signing out on a phone: that device stops getting this person's notifications. */
  @Delete('me/push/devices')
  @HttpCode(204)
  async removeDevice(@Body() body: unknown, @Auth() auth: AccessClaims) {
    const { token } = parseBody(z.object({ token: z.string().min(20).max(4096) }), body);
    await this.pool.query('DELETE FROM push_device WHERE person_id = $1 AND token = $2', [auth.sub, token]);
  }

  @Delete('me/push/subscriptions')
  @HttpCode(204)
  async unsubscribe(@Body() body: unknown, @Auth() auth: AccessClaims) {
    const { endpoint } = parseBody(z.object({ endpoint: z.string().max(1000) }), body);
    await this.pool.query('DELETE FROM push_subscription WHERE endpoint = $1 AND person_id = $2', [endpoint, auth.sub]);
  }
}
