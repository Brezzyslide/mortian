import type pg from 'pg';
import webpush from 'web-push';
import type { AdapterInfo, Channel, Messaging } from '@project/adapters';
import { brand } from '@project/domain';

/** What each push says. Short: a lock screen shows about two lines. */
const TEMPLATES: Record<string, (v: Record<string, string>) => { title: string; body: string; url: string }> = {
  push_job_nearby: (v) => ({ title: 'New job near you', body: `Earn ${v.earning} · from ${v.pickup}`, url: '/app/trips' }),
  push_job_accepted: (v) => ({ title: 'A rider is coming', body: `${v.rider} accepted ${v.reference}.`, url: `/app/deliveries/${v.reference}` }),
  push_job_picked_up: (v) => ({ title: 'Picked up', body: `${v.reference} is on its way.`, url: `/app/deliveries/${v.reference}` }),
  push_job_delivered: (v) => ({ title: 'Delivered', body: `${v.reference} has been delivered.`, url: `/app/deliveries/${v.reference}` }),
  push_payment_received: (v) => ({ title: 'Payment received', body: `${v.amount} for ${v.reference}. Thank you.`, url: `/app/accounts/${v.reference}` }),
};

export function renderPush(templateId: string, vars: Record<string, string>) {
  const t = TEMPLATES[templateId];
  return t ? { ...t(vars), tag: `${templateId}:${vars.reference ?? ''}`, brand: brand.name } : null;
}

export interface WebPushSender {
  send(sub: { endpoint: string; keys: { p256dh: string; auth: string } }, payload: string): Promise<{ statusCode: number }>;
}

/** Real Web Push over the standard protocol (RFC 8030/8291) with VAPID (RFC 8292), via the web-push library. */
export function vapidSender(publicKey: string, privateKey: string, subject: string): WebPushSender {
  return {
    async send(sub, payload) {
      const r = await webpush.sendNotification(sub, payload, { vapidDetails: { subject, publicKey, privateKey }, TTL: 60 * 60, urgency: 'high' });
      return { statusCode: r.statusCode };
    },
  };
}

/**
 * Messaging with push: 'push' messages go to every device the person subscribed (to = person id);
 * everything else goes to the inner provider unchanged. The inner provider also records each push
 * (in sandbox, that is what the console's sandbox inbox shows). A dead subscription (404/410) is
 * deleted. Sending never throws for push: a notification must not fail the work that caused it.
 */
export class PushMessaging implements Messaging {
  readonly info: AdapterInfo;

  constructor(
    /** The provider for everything that is not push (and the recorder of every push). */
    readonly inner: Messaging,
    private readonly pool: pg.Pool,
    private readonly sender: WebPushSender | null,
  ) {
    this.info = inner.info;
  }

  async send(channel: Channel, to: string, templateId: string, vars: Record<string, string>): Promise<{ id: string }> {
    if (channel !== 'push') return this.inner.send(channel, to, templateId, vars);
    const recorded = await this.inner.send('push', to, templateId, vars).catch(() => ({ id: 'unrecorded' }));
    const msg = renderPush(templateId, vars);
    if (!this.sender || !msg) return recorded;
    const subs = await this.pool.query<{ id: string; endpoint: string; p256dh: string; auth: string }>(
      'SELECT id, endpoint, p256dh, auth FROM push_subscription WHERE person_id = $1',
      [to],
    );
    await Promise.all(
      subs.rows.map(async (s) => {
        try {
          await this.sender!.send({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(msg));
          await this.pool.query('UPDATE push_subscription SET last_sent_at = now(), failures = 0 WHERE id = $1', [s.id]);
        } catch (e) {
          const status = (e as { statusCode?: number }).statusCode;
          if (status === 404 || status === 410) await this.pool.query('DELETE FROM push_subscription WHERE id = $1', [s.id]);
          else await this.pool.query('UPDATE push_subscription SET failures = failures + 1 WHERE id = $1', [s.id]);
        }
      }),
    );
    return recorded;
  }
}

/** The underlying provider, seen through a PushMessaging wrapper if there is one. */
export const unwrap = (m: Messaging): Messaging => (m instanceof PushMessaging ? m.inner : m);
