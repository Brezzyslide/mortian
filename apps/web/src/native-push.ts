import { PushNotifications } from '@capacitor/push-notifications';
import { api } from './api';

/**
 * Push in the Android app (Firebase Cloud Messaging). Asks once for permission, sends the device token
 * to the API, and opens the message's page when a notification is tapped. Nothing here runs in the
 * browser; every message is also in the in-app inbox, so a refused permission only means no
 * lock-screen alerts.
 *
 * Not on iPhone yet: there this plugin returns an APNs token, which Firebase cannot send to. iPhone
 * push comes with the Apple developer account (APNs directly, or Firebase's iOS SDK).
 */

const platform = (): 'android' | 'ios' => {
  const cap = (globalThis as { Capacitor?: { getPlatform?: () => string } }).Capacitor;
  return cap?.getPlatform?.() === 'ios' ? 'ios' : 'android';
};

let listening = false;
let token: string | null = null;

/** Registers this device for the signed-in person. Safe to call on every start: the API keeps one row per token. */
export async function startPush(go: (path: string) => void): Promise<void> {
  if (platform() === 'ios') return;
  if (!listening) {
    listening = true;
    await PushNotifications.addListener('registration', (t) => {
      token = t.value;
      void api('/me/push/devices', { body: { platform: platform(), token: t.value } }).catch(() => undefined);
    });
    // A tap on a notification opens what it is about. Only pages inside the app are followed.
    await PushNotifications.addListener('pushNotificationActionPerformed', (a) => {
      const url = (a.notification.data as { url?: unknown } | undefined)?.url;
      if (typeof url === 'string' && /^\/app\/[A-Za-z0-9/_?=&.-]*$/.test(url)) go(url);
    });
  }
  let perm = await PushNotifications.checkPermissions();
  if (perm.receive === 'prompt' || perm.receive === 'prompt-with-rationale') perm = await PushNotifications.requestPermissions();
  if (perm.receive !== 'granted') return;
  await PushNotifications.register();
}

/** Signing out: this device stops getting the person's notifications. */
export async function stopPush(): Promise<void> {
  if (token) await api('/me/push/devices', { method: 'DELETE', body: { token } }).catch(() => undefined);
  token = null;
  await PushNotifications.unregister().catch(() => undefined);
}
