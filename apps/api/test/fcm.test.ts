import { createVerify, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { FcmSender, parseServiceAccount } from '../src/notifications/fcm.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KEY = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const ACCOUNT = { project_id: 'ownam-test', client_email: 'sender@ownam-test.iam.gserviceaccount.com', private_key: KEY };

/** A fake of Google's two endpoints, recording each call. */
function fakeGoogle(send: (body: unknown) => { status: number; body: unknown } = () => ({ status: 200, body: { name: 'projects/ownam-test/messages/1' } })) {
  const calls: { url: string; init: RequestInit }[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (url === 'https://oauth2.googleapis.com/token') return new Response(JSON.stringify({ access_token: 'ya29.test', expires_in: 3600, token_type: 'Bearer' }), { status: 200 });
    const r = send(JSON.parse(String(init.body)));
    return new Response(JSON.stringify(r.body), { status: r.status });
  }) as unknown as typeof fetch;
  return { calls, impl };
}

describe('Firebase Cloud Messaging (HTTP v1)', () => {
  it('reads only a real service-account key', () => {
    expect(parseServiceAccount(JSON.stringify({ type: 'service_account', ...ACCOUNT, extra: 'ignored' }))).toEqual(ACCOUNT);
    expect(() => parseServiceAccount(JSON.stringify({ type: 'authorized_user', ...ACCOUNT }))).toThrow(/service-account key/);
    expect(() => parseServiceAccount(JSON.stringify({ type: 'service_account', project_id: 'x' }))).toThrow();
    expect(() => parseServiceAccount('not json')).toThrow();
  });

  it('signs in with a signed JWT as Google documents, then sends the notification with the page to open', async () => {
    const g = fakeGoogle();
    const now = 1_766_000_000_000;
    const fcm = new FcmSender(ACCOUNT, g.impl, () => now);
    expect(await fcm.send('device-token-123456789012345', { title: 'Delivered', body: 'DJ-000012 was delivered.', url: '/app/deliveries/DJ-000012' })).toBe('sent');

    const [signIn, send] = g.calls;
    expect(signIn!.url).toBe('https://oauth2.googleapis.com/token');
    const form = new URLSearchParams(String(signIn!.init.body));
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    const [h, c, sig] = form.get('assertion')!.split('.');
    expect(JSON.parse(Buffer.from(h!, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(JSON.parse(Buffer.from(c!, 'base64url').toString())).toEqual({
      iss: ACCOUNT.client_email,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now / 1000,
      exp: now / 1000 + 3600,
    });
    expect(createVerify('RSA-SHA256').update(`${h}.${c}`).verify(publicKey, Buffer.from(sig!, 'base64url'))).toBe(true);

    expect(send!.url).toBe('https://fcm.googleapis.com/v1/projects/ownam-test/messages:send');
    expect((send!.init.headers as Record<string, string>).authorization).toBe('Bearer ya29.test');
    expect(JSON.parse(String(send!.init.body))).toEqual({
      message: {
        token: 'device-token-123456789012345',
        notification: { title: 'Delivered', body: 'DJ-000012 was delivered.' },
        data: { url: '/app/deliveries/DJ-000012' },
        android: { priority: 'high' },
      },
    });
  });

  it('reuses the access token until shortly before it expires', async () => {
    const g = fakeGoogle();
    let now = 1_766_000_000_000;
    const fcm = new FcmSender(ACCOUNT, g.impl, () => now);
    const msg = { title: 't', body: 'b', url: '/app/' };
    await fcm.send('device-token-123456789012345', msg);
    await fcm.send('device-token-123456789012345', msg);
    expect(g.calls.filter((c) => c.url.includes('oauth2')).length).toBe(1);
    now += 3600 * 1000;
    await fcm.send('device-token-123456789012345', msg);
    expect(g.calls.filter((c) => c.url.includes('oauth2')).length).toBe(2);
  });

  it('a token Firebase reports unregistered or malformed is gone; anything else is only a failure', async () => {
    const err = (status: number, code: string, message = 'x') => () => ({ status, body: { error: { code: status, message, status: code, details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: code }] } } });
    const msg = { title: 't', body: 'b', url: '/app/' };
    expect(await new FcmSender(ACCOUNT, fakeGoogle(err(404, 'UNREGISTERED')).impl).send('device-token-123456789012345', msg)).toBe('gone');
    expect(await new FcmSender(ACCOUNT, fakeGoogle(err(400, 'INVALID_ARGUMENT', 'The registration token is not a valid FCM registration token')).impl).send('device-token-123456789012345', msg)).toBe('gone');
    // A bare 404 (say, a wrong project id) must not make every device look gone.
    expect(await new FcmSender(ACCOUNT, fakeGoogle(() => ({ status: 404, body: { error: { code: 404, status: 'NOT_FOUND', message: 'Requested entity was not found.' } } })).impl).send('device-token-123456789012345', msg)).toBe('failed');
    expect(await new FcmSender(ACCOUNT, fakeGoogle(err(503, 'UNAVAILABLE')).impl).send('device-token-123456789012345', msg)).toBe('failed');
  });
});
