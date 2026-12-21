import type { FcmSender } from './fcm.js';
import type pg from 'pg';
import webpush from 'web-push';
import type { AdapterInfo, Channel, Messaging } from '@project/adapters';
import { brand } from '@project/domain';

const DOCUMENT: Record<string, string> = {
  national_id: 'national ID card',
  nin_slip: 'NIN slip',
  voters_card: "voter's card",
  passport: 'passport',
  drivers_licence: "driver's licence",
  motorcycle_insurance: 'motorcycle insurance',
  vehicle_licence: 'vehicle licence',
};
const doc = (k: string | undefined) => DOCUMENT[k ?? ''] ?? 'document';

/**
 * What each in-app message says: shown as a push (short: a lock screen shows about two lines) and kept
 * in the person's inbox. These replace SMS for messages to our own customers and riders; texts to third
 * parties and compliance notices stay SMS (docs/integrations.md).
 */
const TEMPLATES: Record<string, (v: Record<string, string>) => { title: string; body: string; url: string }> = {
  push_job_nearby: (v) => ({ title: 'New job near you', body: `Earn ${v.earning} · from ${v.pickup}`, url: '/app/trips' }),
  push_job_accepted: (v) => ({ title: 'A rider is coming', body: `${v.rider} accepted ${v.reference}.`, url: `/app/deliveries/${v.reference}` }),
  push_job_picked_up: (v) => ({ title: 'Picked up', body: `${v.reference} is on its way.`, url: `/app/deliveries/${v.reference}` }),
  push_job_delivered: (v) => ({
    title: 'Delivered',
    body: v.recipient
      ? `${v.reference} was delivered to ${v.recipient}${v.time ? ` at ${v.time}` : ''}, confirmed with their code. See the photos.`
      : `${v.reference} has been delivered.`,
    url: `/app/deliveries/${v.reference}`,
  }),
  push_payment_received: (v) => ({ title: 'Payment received', body: `${v.amount} for ${v.reference}. Thank you.`, url: `/app/accounts/${v.reference}` }),
  // The checkout page, outside the app: only ever a provider link we created (https).
  push_commission_link: (v) => ({ title: 'Commission to pay', body: `You owe ${v.amount} commission from cash deliveries. Tap to pay.`, url: v.url?.startsWith('https://') ? v.url : '/app/earnings' }),
  push_id_expiring: (v) => ({
    title: 'Your ID expires soon',
    body: `Your ${doc(v.document)} expires on ${v.expiresOn} (in ${v.days} day${v.days === '1' ? '' : 's'}). Upload the new one to keep applying.`,
    url: '/app/profile',
  }),
  push_rider_document_expiring: (v) => ({
    title: 'Document expiring',
    body: `Your ${doc(v.document)} expires on ${v.expiresOn} (in ${v.days} day${v.days === '1' ? '' : 's'}). Upload the renewed one so you can keep riding.`,
    url: '/app/earnings',
  }),
  push_rider_suspended: (v) => ({ title: "You can't take jobs right now", body: v.reason ?? 'A required document is missing or expired.', url: '/app/earnings' }),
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
    /** Firebase, for the Android and iOS apps. Null until the service-account key is configured. */
    private readonly fcm: Pick<FcmSender, 'send'> | null = null,
  ) {
    this.info = inner.info;
  }

  async send(channel: Channel, to: string, templateId: string, vars: Record<string, string>): Promise<{ id: string }> {
    if (channel !== 'push') return this.inner.send(channel, to, templateId, vars);
    const recorded = await this.inner.send('push', to, templateId, vars).catch(() => ({ id: 'unrecorded' }));
    const msg = renderPush(templateId, vars);
    // Kept in the person's inbox first: it is there when they open the app even if the push never arrives.
    if (msg) {
      await this.pool
        .query('INSERT INTO notification (person_id, template_id, title, body, url) VALUES ($1, $2, $3, $4, $5)', [to, templateId, msg.title, msg.body.slice(0, 500), msg.url])
        .catch(() => undefined);
    }
    if (!msg) return recorded;
    await this.toApps(to, msg);
    if (!this.sender) return recorded;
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

  /** Every phone-app device of the person, through Firebase. A device Firebase reports as unregistered is forgotten. */
  private async toApps(to: string, msg: { title: string; body: string; url: string }) {
    if (!this.fcm) return;
    const devices = await this.pool.query<{ id: string; token: string }>('SELECT id, token FROM push_device WHERE person_id = $1', [to]).catch(() => ({ rows: [] }));
    await Promise.all(
      devices.rows.map(async (d) => {
        const r = await this.fcm!.send(d.token, msg).catch(() => 'failed' as const);
        if (r === 'gone') await this.pool.query('DELETE FROM push_device WHERE id = $1', [d.id]).catch(() => undefined);
        else if (r === 'sent') await this.pool.query('UPDATE push_device SET last_sent_at = now(), failures = 0 WHERE id = $1', [d.id]).catch(() => undefined);
        else await this.pool.query('UPDATE push_device SET failures = failures + 1 WHERE id = $1', [d.id]).catch(() => undefined);
      }),
    );
  }
}

/** The underlying provider, seen through a PushMessaging wrapper if there is one. */
export const unwrap = (m: Messaging): Messaging => (m instanceof PushMessaging ? m.inner : m);
