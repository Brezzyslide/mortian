import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { SandboxCollections, SandboxMessaging } from '@project/adapters';
import { createTestDatabase, type TestDatabase } from '@project/db';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/main.js';
import { PushMessaging, renderPush, unwrap, type WebPushSender } from '../src/notifications/push.js';

const messaging = new SandboxMessaging();
let db: TestDatabase;
let app: INestApplication;
let http: ReturnType<typeof request>;
const tokens: Record<string, string> = {};
const PUBLIC_KEY = 'B' + 'A'.repeat(86);

const config = loadConfig({
  APP_ENV: 'test',
  DATABASE_URL: process.env.DATABASE_URL,
  AUTH_JWT_SECRET: randomBytes(32).toString('base64'),
  AUTH_OTP_PEPPER: randomBytes(32).toString('base64'),
  AUTH_FIELD_KEY: randomBytes(32).toString('base64'),
  COLLECTIONS_WEBHOOK_SECRET: 'e2e-push-secret-123',
  VAPID_PUBLIC_KEY: PUBLIC_KEY,
});

async function customer(name: string, local: string) {
  const r1 = await http.post('/v1/auth/otp/request').send({ phone: local });
  const code = messaging.lastTo(`+234${local.slice(1)}`)!.vars['code'];
  const r2 = await http.post('/v1/auth/otp/verify').send({ challengeId: r1.body.challengeId, code });
  tokens[name] = r2.body.accessToken;
}
const bearer = (who: string) => ({ Authorization: `Bearer ${tokens[who]}` });
const SUB = (n: number) => ({ endpoint: `https://push.example.net/send/device-${n}`, keys: { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) } });

beforeAll(async () => {
  db = await createTestDatabase();
  app = await createApp(config, { pool: db.pool, messaging, collections: new SandboxCollections(config.COLLECTIONS_WEBHOOK_SECRET) });
  await app.init();
  http = request(app.getHttpServer());
  await customer('ada', '08061110001');
  await customer('bayo', '08061110002');
});
afterAll(async () => {
  await app?.close();
  await db?.drop().catch(() => undefined);
});

describe('push subscriptions', () => {
  it('serves the public key without signing in', async () => {
    expect((await http.get('/v1/push/key').expect(200)).body).toEqual({ publicKey: PUBLIC_KEY });
  });

  it('a signed-in person subscribes a device; bad subscriptions are refused; the device moves with whoever signs in', async () => {
    await http.post('/v1/me/push/subscriptions').send(SUB(1)).expect(401);
    await http.post('/v1/me/push/subscriptions').set(bearer('ada')).send({ ...SUB(1), endpoint: 'http://insecure.example' }).expect(400);
    await http.post('/v1/me/push/subscriptions').set(bearer('ada')).send(SUB(1)).expect(204);
    await http.post('/v1/me/push/subscriptions').set(bearer('ada')).send(SUB(1)).expect(204); // again: no duplicate
    expect((await db.pool.query('SELECT count(*)::int AS n FROM push_subscription')).rows[0].n).toBe(1);
    await http.post('/v1/me/push/subscriptions').set(bearer('bayo')).send(SUB(1)).expect(204);
    const owner = (await db.pool.query('SELECT p.phone FROM push_subscription s JOIN person p ON p.id = s.person_id')).rows[0].phone;
    expect(owner).toBe('+2348061110002');
    // someone else cannot remove it
    await http.delete('/v1/me/push/subscriptions').set(bearer('ada')).send({ endpoint: SUB(1).endpoint }).expect(204);
    expect((await db.pool.query('SELECT count(*)::int AS n FROM push_subscription')).rows[0].n).toBe(1);
    await http.delete('/v1/me/push/subscriptions').set(bearer('bayo')).send({ endpoint: SUB(1).endpoint }).expect(204);
    expect((await db.pool.query('SELECT count(*)::int AS n FROM push_subscription')).rows[0].n).toBe(0);
  });
});

describe('sending pushes', () => {
  it('records every push, sends to each of the person\'s devices, deletes dead ones and never throws', async () => {
    const person = (await db.pool.query(`SELECT id FROM person WHERE phone = '+2348061110001'`)).rows[0].id;
    for (const n of [2, 3, 4]) {
      await db.pool.query('INSERT INTO push_subscription (person_id, endpoint, p256dh, auth) VALUES ($1, $2, $3, $4)', [person, SUB(n).endpoint, SUB(n).keys.p256dh, SUB(n).keys.auth]);
    }
    const sent: { endpoint: string; payload: string }[] = [];
    const sender: WebPushSender = {
      async send(sub, payload) {
        if (sub.endpoint.endsWith('device-3')) throw Object.assign(new Error('gone'), { statusCode: 410 });
        if (sub.endpoint.endsWith('device-4')) throw Object.assign(new Error('busy'), { statusCode: 503 });
        sent.push({ endpoint: sub.endpoint, payload });
        return { statusCode: 201 };
      },
    };
    const inner = new SandboxMessaging();
    const push = new PushMessaging(inner, db.pool, sender);
    await expect(push.send('push', person, 'push_payment_received', { amount: '₦2,500.00', reference: 'FA-000001' })).resolves.toBeTruthy();
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]!.payload)).toMatchObject({ title: 'Payment received', body: '₦2,500.00 for FA-000001. Thank you.', url: '/app/accounts/FA-000001' });
    const left = (await db.pool.query('SELECT endpoint, failures FROM push_subscription WHERE person_id = $1 ORDER BY endpoint', [person])).rows;
    expect(left).toEqual([
      { endpoint: SUB(2).endpoint, failures: 0 },
      { endpoint: SUB(4).endpoint, failures: 1 },
    ]);
    expect(inner.sent.map((m) => m.templateId)).toEqual(['push_payment_received']);
    // SMS still goes to the inner provider untouched
    await push.send('sms', '+2348061110001', 'otp', { code: '123456' });
    expect(inner.lastTo('+2348061110001')?.templateId).toBe('otp');
    expect(unwrap(push)).toBe(inner);
  });

  it('every template the services use has wording', () => {
    for (const t of ['push_job_nearby', 'push_job_accepted', 'push_job_picked_up', 'push_job_delivered', 'push_payment_received', 'push_id_expiring', 'push_rider_document_expiring', 'push_rider_suspended']) {
      expect(renderPush(t, { reference: 'X', rider: 'R', earning: '₦1', pickup: 'P', amount: '₦1' })).toMatchObject({ title: expect.any(String), body: expect.any(String), url: expect.stringMatching(/^\/app\//) });
    }
    expect(renderPush('unknown', {})).toBeNull();
    // The commission link opens the provider's checkout page; anything not https falls back into the app.
    expect(renderPush('push_commission_link', { amount: '₦5,000.00', url: 'https://checkout.example/pay/1' })?.url).toBe('https://checkout.example/pay/1');
    expect(renderPush('push_commission_link', { amount: '₦5,000.00', url: 'javascript:alert(1)' })?.url).toBe('/app/earnings');
    expect(renderPush('push_job_delivered', { reference: 'DJ-1', recipient: 'Ada', time: '14:32' })?.body).toBe('DJ-1 was delivered to Ada at 14:32, confirmed with their code. See the photos.');
  });
});

describe('the in-app inbox', () => {
  it('keeps every in-app message for its person, even with no device to push to; each person reads only their own', async () => {
    const ada = (await db.pool.query(`SELECT id FROM person WHERE phone = '+2348061110001'`)).rows[0].id;
    const bayo = (await db.pool.query(`SELECT id FROM person WHERE phone = '+2348061110002'`)).rows[0].id;
    await db.pool.query('DELETE FROM notification'); // the earlier test's push went to Ada's inbox too
    const push = new PushMessaging(new SandboxMessaging(), db.pool, null); // no push configured at all
    await push.send('push', ada, 'push_job_delivered', { reference: 'DJ-000009', recipient: 'Ada Okafor', time: '14:32' });
    await push.send('push', ada, 'push_rider_suspended', { reason: 'Your licence has expired.' });
    await push.send('push', bayo, 'push_payment_received', { amount: '₦1,000.00', reference: 'FA-000002' });
    await push.send('sms', '+2348061110001', 'auth_otp_login', { code: '123456' }); // SMS is not kept in the inbox

    const mine = (await http.get('/v1/me/notifications').set(bearer('ada')).expect(200)).body;
    expect(mine.unread).toBe(2);
    expect(mine.items.map((n: { title: string }) => n.title)).toEqual(["You can't take jobs right now", 'Delivered']);
    expect(mine.items[1]).toMatchObject({ url: '/app/deliveries/DJ-000009', readAt: null, body: expect.stringContaining('confirmed with their code') });

    // Bayo cannot mark Ada's messages read.
    await http.post('/v1/me/notifications/read').set(bearer('bayo')).send({ ids: [mine.items[0].id] }).expect(204);
    expect((await http.get('/v1/me/notifications').set(bearer('ada')).expect(200)).body.unread).toBe(2);
    await http.post('/v1/me/notifications/read').set(bearer('ada')).send({ ids: [mine.items[1].id] }).expect(204);
    expect((await http.get('/v1/me/notifications').set(bearer('ada')).expect(200)).body.unread).toBe(1);
    await http.post('/v1/me/notifications/read').set(bearer('ada')).send({}).expect(204);
    expect((await http.get('/v1/me/notifications').set(bearer('ada')).expect(200)).body.unread).toBe(0);
    expect((await http.get('/v1/me/notifications').set(bearer('bayo')).expect(200)).body.unread).toBe(1);
    await http.get('/v1/me/notifications').expect(401);
  });
});

describe('phone-app devices (Firebase)', () => {
  it('a device registers to the signed-in person, moves to whoever signs in on it next, and is forgotten when Firebase says it is gone', async () => {
    const ada = (await db.pool.query(`SELECT id FROM person WHERE phone = '+2348061110001'`)).rows[0].id;
    const bayo = (await db.pool.query(`SELECT id FROM person WHERE phone = '+2348061110002'`)).rows[0].id;
    const token = 'fcm-token-aaaaaaaaaaaaaaaaaaaaaaaa';
    await http.post('/v1/me/push/devices').set(bearer('ada')).send({ platform: 'android', token }).expect(204);
    await http.post('/v1/me/push/devices').set(bearer('ada')).send({ platform: 'web', token }).expect(400);
    await http.post('/v1/me/push/devices').send({ platform: 'android', token }).expect(401);

    const sent: { token: string; title: string }[] = [];
    let answer: 'sent' | 'gone' = 'sent';
    const fcm = { send: async (t: string, m: { title: string }) => (sent.push({ token: t, title: m.title }), answer) };
    const push = new PushMessaging(new SandboxMessaging(), db.pool, null, fcm);
    await push.send('push', ada, 'push_payment_received', { amount: '₦1,000.00', reference: 'FA-000001' });
    expect(sent).toEqual([{ token, title: 'Payment received' }]);

    // Bayo signs in on the same phone: Ada's messages no longer go to it.
    await http.post('/v1/me/push/devices').set(bearer('bayo')).send({ platform: 'android', token }).expect(204);
    await push.send('push', ada, 'push_payment_received', { amount: '₦1,000.00', reference: 'FA-000001' });
    expect(sent).toHaveLength(1);
    await push.send('push', bayo, 'push_payment_received', { amount: '₦2,000.00', reference: 'FA-000002' });
    expect(sent).toHaveLength(2);

    // Ada cannot remove Bayo's device; Bayo can, by signing out.
    await http.delete('/v1/me/push/devices').set(bearer('ada')).send({ token }).expect(204);
    expect((await db.pool.query('SELECT count(*)::int AS n FROM push_device WHERE token = $1', [token])).rows[0].n).toBe(1);

    answer = 'gone';
    await push.send('push', bayo, 'push_payment_received', { amount: '₦2,000.00', reference: 'FA-000002' });
    expect((await db.pool.query('SELECT count(*)::int AS n FROM push_device WHERE token = $1', [token])).rows[0].n).toBe(0);
  });
});

