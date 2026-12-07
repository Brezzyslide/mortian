import { CapacitorHttp, registerPlugin } from '@capacitor/core';
import { LocalNotifications } from '@capacitor/local-notifications';
import type { BackgroundGeolocationPlugin } from '@capacitor-community/background-geolocation';
import { brand } from '@project/domain';
import { currentAccessToken, refresh } from './api';
import { API_ORIGIN } from './platform';

/**
 * Rider location inside the phone app, kept up while the screen is locked. It runs only while the
 * rider is online, shows a notification the whole time (Android) or the blue location bar (iOS),
 * and stops when they go offline or sign out. Nothing here runs in the browser.
 */
const BackgroundGeolocation = registerPlugin<BackgroundGeolocationPlugin>('BackgroundGeolocation');

/** At most one report this often; the plugin also waits for 30 m of movement. */
const MIN_GAP_MS = 20_000;
let watcher: Promise<string> | null = null;
let lastSent = 0;

async function send(lat: number, lng: number, retried = false): Promise<void> {
  const token = await currentAccessToken();
  if (!token) return;
  // Native HTTP: Android slows web-view requests after a few minutes in the background.
  const r = await CapacitorHttp.post({
    url: `${API_ORIGIN}/v1/rider/location`,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    data: { lat, lng },
  });
  if (r.status === 401 && !retried && (await refresh())) return send(lat, lng, true);
}

export type TrackingProblem = 'not_authorized' | 'failed';

/** Starts sharing location (once; calling again while running does nothing). */
export async function startTracking(onProblem: (p: TrackingProblem) => void): Promise<void> {
  if (watcher) return;
  // Android 13+: without this the "sharing your location" notification is hidden.
  await LocalNotifications.requestPermissions().catch(() => undefined);
  watcher = BackgroundGeolocation.addWatcher(
    {
      backgroundTitle: `${brand.name}: you are online`,
      backgroundMessage: 'Sharing your location for delivery jobs. Go offline in the app to stop.',
      requestPermissions: true,
      stale: false,
      distanceFilter: 30,
    },
    (location, error) => {
      if (error) {
        onProblem(error.code === 'NOT_AUTHORIZED' ? 'not_authorized' : 'failed');
        return;
      }
      if (!location || Date.now() - lastSent < MIN_GAP_MS) return;
      lastSent = Date.now();
      void send(location.latitude, location.longitude).catch(() => undefined);
    },
  );
  await watcher.catch(() => {
    watcher = null;
    onProblem('failed');
  });
}

export async function stopTracking(): Promise<void> {
  const w = watcher;
  watcher = null;
  lastSent = 0;
  if (w) await BackgroundGeolocation.removeWatcher({ id: await w }).catch(() => undefined);
}

export const openLocationSettings = () => BackgroundGeolocation.openSettings();
