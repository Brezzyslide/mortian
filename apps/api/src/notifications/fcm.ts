import { createSign } from 'node:crypto';

/**
 * Firebase Cloud Messaging (HTTP v1) for the Android and iOS apps. Written from Google's published docs:
 * - send: POST https://fcm.googleapis.com/v1/projects/{project_id}/messages:send, Bearer access token,
 *   scope https://www.googleapis.com/auth/firebase.messaging
 *   (firebase.google.com/docs/cloud-messaging/send/v1-api, …/reference/fcm/rest/v1/projects.messages/send)
 * - access token: a JWT signed RS256 with the service account's private key (iss = client_email,
 *   aud = https://oauth2.googleapis.com/token, exp at most 1 hour after iat), exchanged at
 *   https://oauth2.googleapis.com/token with grant_type urn:ietf:params:oauth:grant-type:jwt-bearer
 *   (developers.google.com/identity/protocols/oauth2/service-account, HTTP/REST)
 * - a token that is gone: UNREGISTERED (HTTP 404), or INVALID_ARGUMENT for a malformed registration token
 *   (firebase.google.com/docs/cloud-messaging/error-codes)
 * Android only for now: on iOS the app's push plugin returns an APNs device token, not an FCM one, so
 * iPhones need APNs directly (or Firebase's iOS SDK); that is decided with the Apple developer account.
 */

export interface ServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
}

/** Parses the service-account JSON Firebase downloads, keeping only what sending needs. Throws if it is not one. */
export function parseServiceAccount(json: string): ServiceAccount {
  const v = JSON.parse(json) as Partial<ServiceAccount> & { type?: string };
  if (v.type !== 'service_account' || !v.project_id || !v.client_email || !v.private_key?.includes('PRIVATE KEY')) {
    throw new Error('FCM_SERVICE_ACCOUNT is not a Firebase service-account key (type "service_account" with project_id, client_email, private_key)');
  }
  return { project_id: v.project_id, client_email: v.client_email, private_key: v.private_key };
}

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

export type FcmResult = 'sent' | 'gone' | 'failed';

export class FcmSender {
  private access: { token: string; until: number } | null = null;

  constructor(
    private readonly account: ServiceAccount,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  /** An access token, reused until a minute before it expires. */
  private async accessToken(): Promise<string> {
    if (this.access && this.access.until > this.now()) return this.access.token;
    const iat = Math.floor(this.now() / 1000);
    const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = b64url(JSON.stringify({ iss: this.account.client_email, scope: SCOPE, aud: TOKEN_URL, iat, exp: iat + 3600 }));
    const sig = createSign('RSA-SHA256').update(`${head}.${claims}`).sign(this.account.private_key);
    const r = await this.fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${head}.${claims}.${b64url(sig)}` }).toString(),
    });
    if (!r.ok) throw new Error(`FCM sign-in failed: HTTP ${r.status}`);
    const body = (await r.json()) as { access_token?: string; expires_in?: number };
    if (!body.access_token) throw new Error('FCM sign-in returned no access token');
    this.access = { token: body.access_token, until: this.now() + Math.max(60, (body.expires_in ?? 3600) - 60) * 1000 };
    return this.access.token;
  }

  /** Sends one notification to one device. 'gone' means the token is dead and should be forgotten. */
  async send(deviceToken: string, msg: { title: string; body: string; url: string }): Promise<FcmResult> {
    let token: string;
    try {
      token = await this.accessToken();
    } catch {
      return 'failed';
    }
    const r = await this.fetchImpl(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(this.account.project_id)}/messages:send`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        message: {
          token: deviceToken,
          notification: { title: msg.title, body: msg.body },
          // Data values must be strings. The app opens this page when the notification is tapped.
          data: { url: msg.url },
          android: { priority: 'high' },
        },
      }),
    }).catch(() => null);
    if (!r) return 'failed';
    if (r.ok) return 'sent';
    if (r.status === 401) this.access = null; // a fresh token next time
    const err = (await r.json().catch(() => null)) as { error?: { status?: string; message?: string; details?: { errorCode?: string }[] } } | null;
    const code = err?.error?.details?.find((d) => d.errorCode)?.errorCode ?? err?.error?.status;
    // Only the documented token errors forget a device: a bare 404 (e.g. a wrong project id) must not wipe every token.
    if (code === 'UNREGISTERED') return 'gone';
    if (code === 'INVALID_ARGUMENT' && /registration token/i.test(err?.error?.message ?? '')) return 'gone';
    return 'failed';
  }
}
