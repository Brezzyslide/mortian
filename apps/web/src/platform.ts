/**
 * Where the app is running. In a browser the API is on the same address (`/v1`). Inside the
 * Android or iOS app the pages are loaded from the phone, so the API's address is built in
 * (VITE_API_ORIGIN, set by apps/mobile when it builds) and requests are cross-origin.
 */
export const API_ORIGIN = (import.meta.env.VITE_API_ORIGIN ?? '').replace(/\/$/, '');

/** True inside the Android or iOS app. The app's native layer adds `window.Capacitor` before the page runs. */
export function isNativeApp(): boolean {
  const cap = (globalThis as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor;
  return typeof cap?.isNativePlatform === 'function' && cap.isNativePlatform();
}

type Push = typeof import('./native-push');
let push: Promise<Push> | null = null;
/** The native push module, loaded only inside the app. */
export function nativePush(): Promise<Push> | null {
  if (!isNativeApp()) return null;
  push ??= import('./native-push');
  return push;
}

type Tracking = typeof import('./native-location');
let tracking: Promise<Tracking> | null = null;
/** The native location module, loaded only inside the app so the web bundle stays small. */
export function nativeLocation(): Promise<Tracking> | null {
  if (!isNativeApp()) return null;
  tracking ??= import('./native-location');
  return tracking;
}
