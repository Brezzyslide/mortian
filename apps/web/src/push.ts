import { api, NoticeError } from './api';

export type PushState = 'unsupported' | 'blocked' | 'on' | 'off' | 'needs-install';

const supported = () => typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
/** iPhones only allow notifications for apps added to the Home Screen. */
const iosBrowser = () => /iPhone|iPad|iPod/.test(navigator.userAgent) && !window.matchMedia?.('(display-mode: standalone)').matches;

/** Registers the service worker (notifications only; it caches nothing). Safe to call often. */
export function registerServiceWorker(): void {
  if (!('serviceWorker' in navigator) || import.meta.env.MODE === 'test') return;
  void navigator.serviceWorker.register('/app/sw.js', { scope: '/app/' }).catch(() => undefined);
}

export async function pushState(): Promise<PushState> {
  if (iosBrowser()) return 'needs-install';
  if (!supported()) return 'unsupported';
  if (Notification.permission === 'denied') return 'blocked';
  const reg = await navigator.serviceWorker.getRegistration('/app/');
  const sub = await reg?.pushManager.getSubscription();
  return sub && Notification.permission === 'granted' ? 'on' : 'off';
}

const b64ToBytes = (b64: string) => {
  const s = atob((b64 + '='.repeat((4 - (b64.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
};

/** Asks permission (must follow a tap), subscribes this device and tells the server. */
export async function turnOnPush(): Promise<void> {
  if (!supported()) throw new NoticeError('This phone cannot show notifications from the browser.');
  const { publicKey } = await api<{ publicKey: string | null }>('/push/key');
  if (!publicKey) throw new NoticeError('Notifications are not switched on yet. Try again later.');
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') throw new NoticeError('Notifications are blocked. Allow them for this site in your browser settings.');
  const reg = (await navigator.serviceWorker.getRegistration('/app/')) ?? (await navigator.serviceWorker.register('/app/sw.js', { scope: '/app/' }));
  await navigator.serviceWorker.ready;
  const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(publicKey) }));
  await api('/me/push/subscriptions', { body: sub.toJSON() });
}

export async function turnOffPush(): Promise<void> {
  const reg = await navigator.serviceWorker.getRegistration('/app/');
  const sub = await reg?.pushManager.getSubscription();
  if (!sub) return;
  await api('/me/push/subscriptions', { method: 'DELETE', body: { endpoint: sub.endpoint } });
  await sub.unsubscribe();
}
